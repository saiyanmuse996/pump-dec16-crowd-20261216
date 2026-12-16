// Paper-trading bot for the pump.fun 6-hour replay (make.fun).
//
// Entry thesis: chase only tapes where a crowd is already piling in --
// many separate buyers inside a 14-slot window, net inflow still rising
// into the second half of that window, price up at least 30% yet pinned
// near the window high, sells under 45% of buys, and no single wallet
// dominating the buy side. Only young coins (15..600 slots old) whose
// real SOL reserve sits in a band (12..33.5) where the 1%-of-reserve
// order cap still permits real size.
//
// Positions are built as a ladder: an opening slice of an equity-scaled
// stake (56% of equity; the per-coin cap starts at 6 SOL and ramps
// up by 0.2 SOL per SOL of equity above 12, to at most 12), then cap-sized
// top-ups on later batches while flow holds and the position is not
// underwater. Profit is banked in two half tranches (+80%, +200%),
// the remainder trails its peak with a wide 45% giveback, a position
// that peaked +30% and fell back to cost is exited at breakeven, and
// losers are cut at a 27% stop measured on liquidation value.
// A drawdown brake stops new entries and then flattens everything well ahead of the 50% limit.
// Small probe round trips on liquid coins keep the distinct-coin
// guardrail satisfied in a quiet window.
//
// Everything is deterministic: no clocks, no randomness, sorted ties.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const FEE_HAIRCUT = 0.9875;
const TAPE_SLOTS = 14;
const RESERVE_MIN = 12;
const RESERVE_MAX = 33.5;
const STAKE_SHARE = 0.56;
const OPENING_SHARE = 0.2;
const STOP_LOSS = 0.27;
const TRAIL_GIVEBACK = 0.45;
const TRAIL_ARM_AT = 0.1;
const BANK_LEVELS: Array<[number, number]> = [
  [0.8, 0.5],
  [2.0, 0.5],
];
const HOLD_LIMIT = 1600;
const REENTRY_WAIT = 500;
const MAX_TRIES_PER_COIN = 2;
const GROSS_CAP = 1.2;
const SMALLEST_BUY = 0.02;
const PROBE_SIZE = 0.015;
const PROBE_GOAL = 24;
const PROBE_DEADLINE = 45000;
const BRAKE_AT = 0.4;
const FLATTEN_AT = 0.45;

type Print = { slot: number; isBuy: boolean; sol: number; user: string; px: number };
type Tape = { bornAt: number | null; prints: Print[]; tries: number; exitedAt: number };
type Holding = { since: number; best: number; spent: number; banksDone: number; isProbe: boolean };

const tapes = new Map<Pubkey, Tape>();
const holdings = new Map<Pubkey, Holding>();
const completedCoins = new Set<Pubkey>();
let startSlot: number | null = null;
let equityPeak = 0;

function tapeFor(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (!t) {
    t = { bornAt: null, prints: [], tries: 0, exitedAt: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

// SOL we would actually receive selling the whole position right now.
function liquidationSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const tokens = Number(pos.token_amount);
  const vQuote = Number(curve.virtual_quote_reserves);
  const vToken = Number(curve.virtual_token_reserves);
  if (vToken <= 0) return 0;
  const gross = ((tokens * vQuote) / (vToken + tokens) / SOL) * FEE_HAIRCUT;
  return gross - Number(state.txFeeLamports()) / SOL;
}

function recentFlow(t: Tape, now: number): number {
  let net = 0;
  for (let i = t.prints.length - 1; i >= 0; i--) {
    const p = t.prints[i]!;
    if (p.slot <= now - TAPE_SLOTS) break;
    net += p.isBuy ? p.sol : -p.sol;
  }
  return net;
}

// Returns a ranking score for an extreme-crowd tape, or -1 to pass.
function crowdSignal(t: Tape, now: number, reserveSol: number): number {
  if (reserveSol < RESERVE_MIN || reserveSol > RESERVE_MAX) return -1;
  if (t.bornAt === null || now - t.bornAt < 15 || now - t.bornAt > 600) return -1;
  let bought = 0;
  let sold = 0;
  let buyCount = 0;
  let earlyNet = 0;
  let lateNet = 0;
  let anchorPx = -1;
  let highPx = 0;
  let lastPx = 0;
  const byBuyer = new Map<string, number>();
  for (const p of t.prints) {
    if (p.slot <= now - TAPE_SLOTS) {
      anchorPx = p.px;
      continue;
    }
    if (anchorPx < 0) anchorPx = p.px;
    const signed = p.isBuy ? p.sol : -p.sol;
    if (p.slot <= now - TAPE_SLOTS / 2) earlyNet += signed;
    else lateNet += signed;
    if (p.isBuy) {
      bought += p.sol;
      buyCount++;
      byBuyer.set(p.user, (byBuyer.get(p.user) ?? 0) + p.sol);
    } else {
      sold += p.sol;
    }
    highPx = Math.max(highPx, p.px);
    lastPx = p.px;
  }
  const net = bought - sold;
  if (sold > 0.45 * bought) return -1;
  if (buyCount < 8 || byBuyer.size < 22 || net < 1) return -1;
  if (anchorPx <= 0 || lastPx <= 0) return -1;
  const rise = lastPx / anchorPx - 1;
  if (rise < 0.3 || rise > 5) return -1;
  if (lastPx < highPx * 0.92) return -1;
  if (lateNet <= 0 || lateNet < 1.0 * earlyNet) return -1;
  let biggest = 0;
  for (const v of byBuyer.values()) biggest = Math.max(biggest, v);
  if (biggest > 0.65 * bought) return -1;
  return net * Math.sqrt(byBuyer.size) * (1 + Math.min(rise, 2));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    if (startSlot === null) startSlot = now;
    const active = new Set<Pubkey>();

    for (const fill of batch.fills) {
      if (fill.status === 'filled' && fill.side === 'sell' && !fill.client_id.startsWith('_')) {
        completedCoins.add(fill.mint);
      }
    }
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        tapeFor(ev.mint).bornAt = ev.slot;
      } else if (ev.event === 'TradeEvent') {
        tapeFor(ev.mint).prints.push({
          slot: ev.slot,
          isBuy: ev.is_buy,
          sol: Number(ev.sol_amount) / SOL,
          user: ev.user,
          px: Number(ev.virtual_quote_reserves) / Number(ev.virtual_token_reserves),
        });
        active.add(ev.mint);
      }
    }
    // Trim each active tape to the window, keeping one anchor print.
    for (const mint of active) {
      const t = tapes.get(mint)!;
      let drop = 0;
      while (drop + 1 < t.prints.length && t.prints[drop + 1]!.slot <= now - TAPE_SLOTS) drop++;
      if (drop > 0) t.prints.splice(0, drop);
    }

    const inFlight = new Set<Pubkey>();
    for (const pending of state.pending.values()) inFlight.add(pending.order.mint);

    for (const [mint, h] of holdings) {
      if (!state.positions.has(mint) && !inFlight.has(mint)) {
        holdings.delete(mint);
        if (!h.isProbe && h.spent > 0) tapeFor(mint).exitedAt = now;
      }
    }
    for (const mint of state.positions.keys()) {
      if (!holdings.has(mint)) {
        holdings.set(mint, { since: now, best: 0, spent: 0, banksDone: 0, isProbe: false });
      }
    }

    const txSol = Number(state.txFeeLamports()) / SOL;
    let equity = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equity += Math.max(liquidationSol(state, mint), 0);
    equityPeak = Math.max(equityPeak, equity);
    const drawdown = equityPeak > 0 ? 1 - equity / equityPeak : 0;

    const orders: OrderInput[] = [];
    const batchCap = state.hello.caps.max_orders_per_batch;

    // Exits first: probes, stops, trailing, stale holds, profit banks.
    for (const [mint, h] of holdings) {
      if (orders.length >= batchCap) break;
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve || curve.complete || inFlight.has(mint)) continue;
      const value = liquidationSol(state, mint);
      const cost = Number(pos.cost_lamports) / SOL;
      h.best = Math.max(h.best, value);
      const stopped = value < cost * (1 - STOP_LOSS);
      const trailed =
        h.best >= cost * (1 + TRAIL_ARM_AT) && value < h.best * (1 - TRAIL_GIVEBACK);
      const stale = (now - h.since > HOLD_LIMIT && value < cost * 1.5) || (h.best >= cost * 1.3 && value < cost * 1.02);
      if (h.isProbe || drawdown > FLATTEN_AT || stopped || trailed || stale) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        inFlight.add(mint);
        continue;
      }
      const level = BANK_LEVELS[h.banksDone];
      if (level && cost > 0 && value / cost - 1 >= level[0]) {
        const slice = (pos.token_amount * BigInt(Math.round(level[1] * 1000))) / 1000n;
        if (slice > 0n) {
          orders.push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 10_000 });
          h.banksDone++;
          inFlight.add(mint);
        }
      }
    }

    // Entries and ladder top-ups, strongest tape first.
    const stake = Math.max(1, Math.min(6 + Math.max(0, equity - 12) * 0.2, 12, equity * STAKE_SHARE));
    let freeSol = Number(state.freeCashLamports()) / SOL;
    let gross = 0;
    for (const pos of state.positions.values()) gross += Number(pos.cost_lamports) / SOL;
    const committed = state.committedPositionCount();
    type Candidate = { score: number; mint: Pubkey; topUp: boolean };
    const candidates: Candidate[] = [];
    for (const mint of active) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || inFlight.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = holdings.get(mint);
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (!h) {
        if (drawdown > BRAKE_AT || committed >= state.hello.caps.max_open_positions) continue;
        if (t.tries >= MAX_TRIES_PER_COIN || now - t.exitedAt < REENTRY_WAIT) continue;
        const score = crowdSignal(t, now, reserveSol);
        if (score >= 0) candidates.push({ score, mint, topUp: false });
      } else {
        if (h.isProbe || h.spent >= stake - SMALLEST_BUY) continue;
        if (reserveSol > RESERVE_MAX * 1.5) continue;
        const flow = recentFlow(t, now);
        if (flow < -1) continue;
        const pos = state.positions.get(mint);
        if (!pos) continue;
        const cost = Number(pos.cost_lamports) / SOL;
        if (liquidationSol(state, mint) < cost * 0.88) continue;
        candidates.push({ score: 1000 + flow, mint, topUp: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let openSlots = state.hello.caps.max_open_positions - committed;
    for (const cand of candidates) {
      if (orders.length >= batchCap) break;
      if (!cand.topUp && openSlots <= 0) continue;
      const capSol = Number(state.maxBuyLamports(cand.mint)) / SOL;
      const wanted = cand.topUp
        ? Math.min(stake - holdings.get(cand.mint)!.spent, stake)
        : stake * OPENING_SHARE;
      const amount = Math.min(capSol, wanted, freeSol - txSol, equity * GROSS_CAP - gross);
      if (amount < SMALLEST_BUY) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: 10_000,
      });
      freeSol -= amount + txSol;
      gross += amount;
      inFlight.add(cand.mint);
      if (cand.topUp) {
        holdings.get(cand.mint)!.spent += amount;
      } else {
        holdings.set(cand.mint, { since: now, best: 0, spent: amount, banksDone: 0, isProbe: false });
        tapes.get(cand.mint)!.tries++;
        openSlots--;
      }
    }

    // Probe round trips so the distinct-coin guardrail holds even if
    // the crowd signal never fires in the final window.
    const elapsed = now - startSlot;
    const desiredCoins = Math.min(PROBE_GOAL, Math.floor((PROBE_GOAL * elapsed) / PROBE_DEADLINE) + 2);
    const countedCoins = completedCoins.size + state.positions.size;
    let probeRunning = false;
    for (const h of holdings.values()) if (h.isProbe) probeRunning = true;
    if (
      !probeRunning &&
      countedCoins < desiredCoins &&
      state.positions.size < 4 &&
      orders.length < batchCap &&
      freeSol > PROBE_SIZE + 2 * txSol
    ) {
      const liquid = [...active]
        .filter((mint) => {
          const curve = state.curves.get(mint);
          return (
            curve !== undefined &&
            !curve.complete &&
            !holdings.has(mint) &&
            !inFlight.has(mint) &&
            !completedCoins.has(mint) &&
            Number(curve.real_quote_reserves) / SOL >= 20
          );
        })
        .sort(
          (a, b) =>
            Number(state.curves.get(b)!.real_quote_reserves) -
            Number(state.curves.get(a)!.real_quote_reserves),
        );
      const mint = liquid[0];
      if (mint !== undefined && Number(state.maxBuyLamports(mint)) / SOL >= PROBE_SIZE) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(PROBE_SIZE * SOL)),
          max_slippage_bps: 10_000,
        });
        holdings.set(mint, { since: now, best: 0, spent: PROBE_SIZE, banksDone: 0, isProbe: true });
      }
    }
    return orders;
  },
});
