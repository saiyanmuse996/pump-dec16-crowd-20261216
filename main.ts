// Crowd-ladder paper bot for the Pump.fun 6H sprint (Dec 16).
// Paper money only; deterministic; no network, no randomness.
//
// Each coin keeps a short rolling tape of its recorded trades. A coin becomes
// a buy when it is at least 150 slots old, its real SOL reserve sits in the
// 2..60 band, and the last 30 slots show a broad crowd pushing price at
// least 45% up near the window high: eight or more distinct buyers, net
// inflow accelerating into the newer half of the window, and sellers still
// under 45% of bought SOL. The position ladders up in cap-sized adds only
// while price steps up and the position is not underwater, toward 56% of
// equity capped at 6 SOL of cost. Exits bank half at +200% and half the rest
// at +500%, trail 45% off the peak value, cut at -20%, and leave at
// breakeven once a position that doubled slips back to cost. Tiny probe
// round trips keep the distinct-mint guardrail satisfied.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const WINDOW = 30;
const MIN_NET_SOL = 1;
const MIN_BUYS = 3;
const MIN_BUYERS = 8;
const RISE_MIN = 0.45;
const RISE_MAX = 1.5;
const ACCEL = 1;
const NEAR_HIGH = 0.95;
const RESERVE_MIN_SOL = 2;
const RESERVE_MAX_SOL = 60;
const AGE_MIN_SLOTS = 150;
const AGE_MAX_SLOTS = 100000;
const SOLD_FRAC_MAX = 0.45;
const STAKE_SHARE = 0.56;
const STAKE_CAP_SOL = 6;
const INITIAL_SOL = 0.5;
const ADD_SOL = 0.8;
const MIN_BUY_SOL = 0.01;
const STOP_FRAC = 0.2;
const TRAIL_FRAC = 0.45;
const TRAIL_ARM = 0.05;
const BREAKEVEN_ARM = 2;
const BANK_LEVELS: Array<[number, number]> = [
  [3.0, 0.5],
  [6.0, 0.5],
];
const MAX_HOLD_SLOTS = 1500;
const COOLDOWN_SLOTS = 150;
const MAX_ENTRIES = 2;
const MAX_EXPOSURE_SOL = 10;
const PROBE_SOL = 0.012;
const PROBE_TARGET_COINS = 25;
const BUY_SLIP_BPS = 1500;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  banked: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const probes = new Map<string, boolean>();
const myCoins = new Set<string>();
let firstTime: number | null = null;
let lastTime: number | null = null;

function tapeOf(mint: string): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

function entrySignal(t: Tape, now: number, reserveSol: number): boolean {
  if (reserveSol < RESERVE_MIN_SOL || reserveSol > RESERVE_MAX_SOL) return false;
  if (t.created === null) return false;
  const age = now - t.created;
  if (age < AGE_MIN_SLOTS || age > AGE_MAX_SLOTS) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const buyers = new Set<string>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys += 1;
      buyers.add(tr.user);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (buySol <= 0 || sellSol >= SOLD_FRAC_MAX * buySol) return false;
  if (startPrice <= 0) return false;
  const up = last / startPrice - 1;
  if (up < RISE_MIN || up > RISE_MAX) return false;
  if (last < high * NEAR_HIGH) return false;
  if (netNew <= 0 || netNew < ACCEL * netOld) return false;
  return true;
}

function flow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

await runBot({
  onBatch(state, batch) {
    const now = batch.slot;
    const traded = new Set<string>();
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / LAMPORTS,
          user: e.user,
          price: Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
      }
    }
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - WINDOW - 5) cut += 1;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const pendingByMint = new Map<string, number>();
    const sellPending = new Set<string>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      if (po.order.side === 'sell') sellPending.add(po.order.mint);
    }
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;
    const equitySol = Number(state.cash) / LAMPORTS +
      [...state.positions.values()].reduce((s, h) => s + Number(h.cost_lamports) / LAMPORTS, 0);
    const stakeSol = Math.min(STAKE_CAP_SOL, STAKE_SHARE * Math.max(equitySol, 1));

    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries -= 1;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const tokens = Number(pos.token_amount);
      const vq = Number(curve.virtual_quote_reserves);
      const vt = Number(curve.virtual_token_reserves);
      const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      let exit = h.exiting;
      if (!exit && value < cost * (1 - STOP_FRAC)) exit = true;
      if (!exit && h.peakValue >= cost * BREAKEVEN_ARM && value <= cost) exit = true;
      if (!exit && h.peakValue >= cost * (1 + TRAIL_ARM) && value < h.peakValue * (1 - TRAIL_FRAC)) exit = true;
      if (!exit && now - h.opened > MAX_HOLD_SLOTS) exit = true;
      if (!exit && h.banked < BANK_LEVELS.length && value >= cost * BANK_LEVELS[h.banked]![0]) {
        if (!sellPending.has(mint) && orders.length < cap) {
          const part = (pos.token_amount * BigInt(Math.round(BANK_LEVELS[h.banked]![1] * 1000))) / 1000n;
          if (part > 0n) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            sellPending.add(mint);
          }
        }
        h.banked += 1;
        continue;
      }
      if (!exit || sellPending.has(mint) || orders.length >= cap) continue;
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      sellPending.add(mint);
    }

    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES || now - t.lastExit < COOLDOWN_SLOTS) continue;
        if (!entrySignal(t, now, reserveSol)) continue;
        want = Math.min(INITIAL_SOL, stakeSol);
      } else {
        if (h.exiting || !h.filled || h.invested >= stakeSol - MIN_BUY_SOL) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice) continue;
        if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
        if (flow(t, now, WINDOW) < 0) continue;
        if (reserveSol > RESERVE_MAX_SOL) continue;
        want = Math.min(ADD_SOL, stakeSol - h.invested);
      }
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, MAX_EXPOSURE_SOL - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_BUY_SOL) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: BUY_SLIP_BPS,
      });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          opened: now, peakValue: 0, invested: amount, exiting: false,
          filled: false, lastAddPrice: price, lastValue: 0, banked: 0,
        });
        t.entries += 1;
        slotsLeft -= 1;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    if (probes.size < 1 && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / 14_400);
      if (myCoins.size < Math.ceil(PROBE_TARGET_COINS * pace)) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (myCoins.has(mint)) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
          if (capSol < PROBE_SOL || free < PROBE_SOL + tx) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(PROBE_SOL * LAMPORTS)),
            max_slippage_bps: 10_000,
          });
          probes.set(mint, false);
          free -= PROBE_SOL + tx;
        }
      }
    }

    return orders;
  },
});
