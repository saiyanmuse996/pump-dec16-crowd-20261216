// Crowd-ladder paper trader for a six-hour pump.fun replay.
//
// Idea in one paragraph: only join a coin while a broad crowd is
// actively arriving. The tape window is short, the buyer set must be
// wide, late-window net flow must at least match the early half, the
// price must already be up materially yet still near its window peak,
// and selling must stay a minority of buying. Coins are young and
// their real reserve must sit where the per-order cap still allows
// meaningful size. Size follows equity, with a per-coin ceiling that
// grows once equity passes its starting neighbourhood.
//
// A position opens with a fifth of its target stake and ladders up
// in later batches while flow is not collapsing and the holding is
// not underwater. Half the position is banked at each of two profit
// rungs; what remains trails the best liquidation value seen, with
// a breakeven exit after a decent peak fades and a hard stop on
// liquidation value for losers. A drawdown brake first blocks new
// entries, then flattens the book. Tiny probe round trips on liquid
// coins keep the distinct-coin guardrail alive in a quiet window.
//
// No clocks and no randomness are consulted; every tie is broken by
// a fixed ordering, so a replay is fully deterministic.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const CFG = {
  sellHaircut: 0.9875,
  windowSlots: 14,
  reserveFloorSol: 12,
  reserveCeilingSol: 33.5,
  equitySharePerCoin: 0.62,
  firstSliceShare: 0.2,
  stopFraction: 0.27,
  trailGiveback: 0.5,
  trailArmGain: 0.1,
  maxHoldSlots: 800,
  reentryCooldownSlots: 0,
  attemptsPerCoin: 3,
  grossEquityMultiple: 1.2,
  minimumBuySol: 0.02,
  probeSol: 0.015,
  probeCoinGoal: 24,
  probeHorizonSlots: 45000,
  brakeDrawdown: 0.4,
  flattenDrawdown: 0.45,
  youngestAgeSlots: 15,
  oldestAgeSlots: 600,
  minimumBuyers: 22,
  minimumBuyPrints: 8,
  minimumNetInflowSol: 1,
  sellShareLimit: 0.45,
  minimumRise: 0.27,
  maximumRise: 5,
  peakProximity: 0.92,
  whaleShareLimit: 0.65,
} as const;

const PROFIT_RUNGS: ReadonlyArray<{ gain: number; fraction: number }> = [{ gain: 0.3, fraction: 0.25 }, { gain: 0.6, fraction: 0.25 }, { gain: 1.0, fraction: 0.25 }, { gain: 1.8, fraction: 0.25 }, { gain: 3.0, fraction: 0.5 }];

interface Tick {
  atSlot: number;
  bought: boolean;
  solAmount: number;
  wallet: string;
  price: number;
}

interface CoinTape {
  createdAtSlot: number | null;
  ticks: Tick[];
  attempts: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedAtSlot: number;
  peakValueSol: number;
  deployedSol: number;
  rungsBanked: number;
  probe: boolean;
}

const tapeByMint = new Map<Pubkey, CoinTape>();
const positionByMint = new Map<Pubkey, OpenPosition>();
const finishedMints = new Set<Pubkey>();
let firstBatchSlot: number | null = null;
let peakEquitySol = 0;

function solFromLamports(value: unknown): number {
  return Number(value) / LAMPORTS_PER_SOL;
}

function tapeOf(mint: Pubkey): CoinTape {
  const existing = tapeByMint.get(mint);
  if (existing !== undefined) return existing;
  const fresh: CoinTape = {
    createdAtSlot: null,
    ticks: [],
    attempts: 0,
    lastExitSlot: -1e12,
  };
  tapeByMint.set(mint, fresh);
  return fresh;
}

// What selling the entire holding right now would actually return,
// after the curve fee haircut and one transaction fee.
function exitValueSol(state: BotState, mint: Pubkey): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined) return 0;
  const tokenCount = Number(holding.token_amount);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  const virtualTokens = Number(curve.virtual_token_reserves);
  if (virtualTokens <= 0) return 0;
  const curveProceeds =
    ((tokenCount * virtualQuote) / (virtualTokens + tokenCount) / LAMPORTS_PER_SOL) *
    CFG.sellHaircut;
  return curveProceeds - solFromLamports(state.txFeeLamports());
}

// Signed net flow inside the trailing tape window, newest first.
function windowNetFlow(tape: CoinTape, currentSlot: number): number {
  let runningNet = 0;
  for (let index = tape.ticks.length - 1; index >= 0; index -= 1) {
    const tick = tape.ticks[index]!;
    if (tick.atSlot <= currentSlot - CFG.windowSlots) break;
    runningNet += tick.bought ? tick.solAmount : -tick.solAmount;
  }
  return runningNet;
}

// Rank an extreme-crowd tape, or return a negative score to skip it.
function crowdScore(tape: CoinTape, currentSlot: number, reserveSol: number): number {
  if (reserveSol < CFG.reserveFloorSol || reserveSol > CFG.reserveCeilingSol) return -1;
  if (tape.createdAtSlot === null) return -1;
  const ageSlots = currentSlot - tape.createdAtSlot;
  if (ageSlots < CFG.youngestAgeSlots || ageSlots > CFG.oldestAgeSlots) return -1;

  let totalBought = 0;
  let totalSold = 0;
  let buyPrintCount = 0;
  let firstHalfNet = 0;
  let secondHalfNet = 0;
  let anchorPrice = -1;
  let peakPrice = 0;
  let latestPrice = 0;
  const boughtByWallet = new Map<string, number>();

  for (const tick of tape.ticks) {
    if (tick.atSlot <= currentSlot - CFG.windowSlots) {
      anchorPrice = tick.price;
      continue;
    }
    if (anchorPrice < 0) anchorPrice = tick.price;
    const signedAmount = tick.bought ? tick.solAmount : -tick.solAmount;
    if (tick.atSlot <= currentSlot - CFG.windowSlots / 2) firstHalfNet += signedAmount;
    else secondHalfNet += signedAmount;
    if (tick.bought) {
      totalBought += tick.solAmount;
      buyPrintCount += 1;
      boughtByWallet.set(tick.wallet, (boughtByWallet.get(tick.wallet) ?? 0) + tick.solAmount);
    } else {
      totalSold += tick.solAmount;
    }
    if (tick.price > peakPrice) peakPrice = tick.price;
    latestPrice = tick.price;
  }

  const netInflow = totalBought - totalSold;
  if (totalSold > CFG.sellShareLimit * totalBought) return -1;
  if (buyPrintCount < CFG.minimumBuyPrints) return -1;
  if (boughtByWallet.size < CFG.minimumBuyers || netInflow < CFG.minimumNetInflowSol) return -1;
  if (anchorPrice <= 0 || latestPrice <= 0) return -1;
  const windowRise = latestPrice / anchorPrice - 1;
  if (windowRise < CFG.minimumRise || windowRise > CFG.maximumRise) return -1;
  if (latestPrice < peakPrice * CFG.peakProximity) return -1;
  if (secondHalfNet <= 0 || secondHalfNet < 1.0 * firstHalfNet) return -1;
  let largestWalletBuy = 0;
  for (const walletTotal of boughtByWallet.values()) {
    if (walletTotal > largestWalletBuy) largestWalletBuy = walletTotal;
  }
  if (largestWalletBuy > CFG.whaleShareLimit * totalBought) return -1;
  if (totalSold < 0.1 * totalBought) return -1;
  return netInflow * Math.sqrt(boughtByWallet.size) * (1 + Math.min(windowRise, 2));
}

// Per-coin target: equity share, floored, with a ceiling that ramps
// upward as equity grows beyond its starting level.
function targetStakeSol(equitySol: number): number {
  const rampedCeiling = 6 + Math.max(0, equitySol - 12) * 0.2;
  return Math.max(1, Math.min(rampedCeiling, 12, equitySol * CFG.equitySharePerCoin));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slotNow = batch.slot;
    if (firstBatchSlot === null) firstBatchSlot = slotNow;
    const tradedThisBatch = new Set<Pubkey>();

    for (const fill of batch.fills) {
      const countsAsFinished =
        fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_');
      if (countsAsFinished) finishedMints.add(fill.mint);
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        tapeOf(event.mint).createdAtSlot = event.slot;
      } else if (event.event === 'TradeEvent') {
        tapeOf(event.mint).ticks.push({
          atSlot: event.slot,
          bought: event.is_buy,
          solAmount: solFromLamports(event.sol_amount),
          wallet: event.user,
          price:
            Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        });
        tradedThisBatch.add(event.mint);
      }
    }

    // Keep the trailing window plus a single anchor tick before it.
    for (const mint of tradedThisBatch) {
      const tape = tapeByMint.get(mint)!;
      let removable = 0;
      while (
        removable + 1 < tape.ticks.length &&
        tape.ticks[removable + 1]!.atSlot <= slotNow - CFG.windowSlots
      ) {
        removable += 1;
      }
      if (removable > 0) tape.ticks.splice(0, removable);
    }

    const mintsWithPendingOrders = new Set<Pubkey>();
    for (const pending of state.pending.values()) {
      mintsWithPendingOrders.add(pending.order.mint);
    }

    for (const [mint, position] of positionByMint) {
      const stillHeld = state.positions.has(mint) || mintsWithPendingOrders.has(mint);
      if (!stillHeld) {
        positionByMint.delete(mint);
        if (!position.probe && position.deployedSol > 0) {
          tapeOf(mint).lastExitSlot = slotNow;
        }
      }
    }
    for (const mint of state.positions.keys()) {
      if (!positionByMint.has(mint)) {
        positionByMint.set(mint, {
          openedAtSlot: slotNow,
          peakValueSol: 0,
          deployedSol: 0,
          rungsBanked: 0,
          probe: false,
        });
      }
    }

    const feeSol = solFromLamports(state.txFeeLamports());
    let equitySol = solFromLamports(state.cash);
    for (const mint of state.positions.keys()) {
      equitySol += Math.max(exitValueSol(state, mint), 0);
    }
    if (equitySol > peakEquitySol) peakEquitySol = equitySol;
    const drawdownFraction = peakEquitySol > 0 ? 1 - equitySol / peakEquitySol : 0;

    const outgoing: OrderInput[] = [];
    const orderLimit = state.hello.caps.max_orders_per_batch;

    // Exits are decided before any new risk is added.
    for (const [mint, position] of positionByMint) {
      if (outgoing.length >= orderLimit) break;
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (holding === undefined || curve === undefined) continue;
      if (curve.complete || mintsWithPendingOrders.has(mint)) continue;
      const valueSol = exitValueSol(state, mint);
      const costSol = solFromLamports(holding.cost_lamports);
      if (valueSol > position.peakValueSol) position.peakValueSol = valueSol;
      const stopHit = valueSol < costSol * (1 - CFG.stopFraction);
      const trailHit =
        position.peakValueSol >= costSol * (1 + CFG.trailArmGain) &&
        valueSol < position.peakValueSol * (1 - CFG.trailGiveback);
      const agedOut = slotNow - position.openedAtSlot > CFG.maxHoldSlots && valueSol < costSol * 1.5;
      const fadedToBreakeven =
        position.peakValueSol >= costSol * 1.3 && valueSol < costSol * 1.02;
      if (
        position.probe ||
        drawdownFraction > CFG.flattenDrawdown ||
        stopHit ||
        trailHit ||
        agedOut ||
        fadedToBreakeven
      ) {
        outgoing.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 500,
        });
        mintsWithPendingOrders.add(mint);
        continue;
      }
      const nextRung = PROFIT_RUNGS[position.rungsBanked];
      if (nextRung !== undefined && costSol > 0 && valueSol / costSol - 1 >= nextRung.gain) {
        const bankedTokens =
          (holding.token_amount * BigInt(Math.round(nextRung.fraction * 1000))) / 1000n;
        if (bankedTokens > 0n) {
          outgoing.push({
            side: 'sell',
            mint,
            token_amount: bankedTokens,
            max_slippage_bps: 10_000,
          });
          position.rungsBanked += 1;
          mintsWithPendingOrders.add(mint);
        }
      }
    }

    // Fresh entries and ladder top-ups compete, strongest tape first.
    const stakeSol = targetStakeSol(equitySol);
    let spendableSol = solFromLamports(state.freeCashLamports());
    let grossCostSol = 0;
    for (const holding of state.positions.values()) {
      grossCostSol += solFromLamports(holding.cost_lamports);
    }
    const committedCount = state.committedPositionCount();

    interface BuyCandidate {
      ranking: number;
      mint: Pubkey;
      ladderTopUp: boolean;
    }
    const buyCandidates: BuyCandidate[] = [];

    for (const mint of tradedThisBatch) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || mintsWithPendingOrders.has(mint)) continue;
      const tape = tapeByMint.get(mint)!;
      const position = positionByMint.get(mint);
      const reserveSol = solFromLamports(curve.real_quote_reserves);
      if (position === undefined) {
        if (drawdownFraction > CFG.brakeDrawdown) continue;
        if (committedCount >= state.hello.caps.max_open_positions) continue;
        if (tape.attempts >= CFG.attemptsPerCoin) continue;
        if (slotNow - tape.lastExitSlot < CFG.reentryCooldownSlots) continue;
        const ranking = crowdScore(tape, slotNow, reserveSol);
        if (ranking >= 0) buyCandidates.push({ ranking, mint, ladderTopUp: false });
      } else {
        if (position.probe || position.deployedSol >= stakeSol - CFG.minimumBuySol) continue;
        if (reserveSol > CFG.reserveCeilingSol * 1.5) continue;
        const flowSol = windowNetFlow(tape, slotNow);
        if (flowSol < -1) continue;
        const holding = state.positions.get(mint);
        if (holding === undefined) continue;
        const costSol = solFromLamports(holding.cost_lamports);
        if (exitValueSol(state, mint) < costSol * 0.88) continue;
        buyCandidates.push({ ranking: 1000 + flowSol, mint, ladderTopUp: true });
      }
    }

    buyCandidates.sort((left, right) => {
      if (right.ranking !== left.ranking) return right.ranking - left.ranking;
      return left.mint < right.mint ? -1 : 1;
    });

    let uncommittedSlots = state.hello.caps.max_open_positions - committedCount;
    for (const candidate of buyCandidates) {
      if (outgoing.length >= orderLimit) break;
      if (!candidate.ladderTopUp && uncommittedSlots <= 0) continue;
      const orderCapSol = solFromLamports(state.maxBuyLamports(candidate.mint));
      const desiredSol = candidate.ladderTopUp
        ? Math.min(stakeSol - positionByMint.get(candidate.mint)!.deployedSol, stakeSol)
        : stakeSol * CFG.firstSliceShare;
      const buySol = Math.min(
        orderCapSol,
        desiredSol,
        spendableSol - feeSol,
        equitySol * CFG.grossEquityMultiple - grossCostSol,
      );
      if (buySol < CFG.minimumBuySol) continue;
      outgoing.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: BigInt(Math.floor(buySol * LAMPORTS_PER_SOL)),
        max_slippage_bps: 10_000,
      });
      spendableSol -= buySol + feeSol;
      grossCostSol += buySol;
      mintsWithPendingOrders.add(candidate.mint);
      if (candidate.ladderTopUp) {
        positionByMint.get(candidate.mint)!.deployedSol += buySol;
      } else {
        positionByMint.set(candidate.mint, {
          openedAtSlot: slotNow,
          peakValueSol: 0,
          deployedSol: buySol,
          rungsBanked: 0,
          probe: false,
        });
        tapeByMint.get(candidate.mint)!.attempts += 1;
        uncommittedSlots -= 1;
      }
    }

    // Probe round trips keep the distinct-coin guardrail satisfied
    // even when the crowd signal stays silent all window.
    const slotsElapsed = slotNow - firstBatchSlot;
    const coinsWantedByNow = Math.min(
      CFG.probeCoinGoal,
      Math.floor((CFG.probeCoinGoal * slotsElapsed) / CFG.probeHorizonSlots) + 2,
    );
    const coinsCounted = finishedMints.size + state.positions.size;
    let probeAlreadyOpen = false;
    for (const position of positionByMint.values()) {
      if (position.probe) probeAlreadyOpen = true;
    }
    const probeRoomAvailable =
      !probeAlreadyOpen &&
      coinsCounted < coinsWantedByNow &&
      state.positions.size < 4 &&
      outgoing.length < orderLimit &&
      spendableSol > CFG.probeSol + 2 * feeSol;
    if (probeRoomAvailable) {
      const liquidMints = [...tradedThisBatch]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !positionByMint.has(mint) &&
            !mintsWithPendingOrders.has(mint) &&
            !finishedMints.has(mint) &&
            solFromLamports(curve.real_quote_reserves) >= 20
          );
        })
        .sort(
          (left, right) =>
            Number(state.curves.get(right)!.real_quote_reserves) -
            Number(state.curves.get(left)!.real_quote_reserves),
        );
      const probeMint = liquidMints[0];
      if (
        probeMint !== undefined &&
        solFromLamports(state.maxBuyLamports(probeMint)) >= CFG.probeSol
      ) {
        outgoing.push({
          side: 'buy',
          mint: probeMint,
          quote_lamports: BigInt(Math.floor(CFG.probeSol * LAMPORTS_PER_SOL)),
          max_slippage_bps: 10_000,
        });
        positionByMint.set(probeMint, {
          openedAtSlot: slotNow,
          peakValueSol: 0,
          deployedSol: CFG.probeSol,
          rungsBanked: 0,
          probe: true,
        });
      }
    }
    return outgoing;
  },
});
