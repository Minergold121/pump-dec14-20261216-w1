// Tape Breadth Sniper — pumpfun-replay/v2 paper bot (6h forward window).
//
// Thesis: a fresh bonding curve that is going to run announces itself with
// breadth, not one whale. Many distinct wallets buying, buy SOL clearly
// ahead of sell SOL on the recent tape, price up from launch but not yet
// vertical, and still printing near its high. This bot scores every active
// curve on those signals, buys only the strongest few at a fraction of a
// SOL (always inside the harness reserve cap), banks part into strength,
// trails the remainder, and leaves fast on a stop, a tape flip, or a clock.
// Tiny probes on liquid rising curves fill any shortfall against the
// 20-distinct-coin guardrail so filler never risks real size.
//
// Deterministic: decisions are a pure function of delivered batches.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 54_000; // ~6h at 0.4s/slot; pacing only

// Entry gate for full-size trades.
const AGE_MIN = 30;
const AGE_MAX = 10_000;
const RESERVE_MIN_SOL = 6;
const RESERVE_MAX_SOL = 65;
const TRADES_MIN = 24;
const BUYERS_MIN = 16;
const TAPE_LEN = 44;
const TAPE_BUY_MIN_SOL = 2.6;
const BUY_SELL_MIN = 2.6;
const BUY_SHARE_MIN = 0.6;
const MEDIAN_BUY_MIN = 0.035;
const RUN_MIN = 1.15;
const RUN_MAX = 3.6;
const NEAR_PEAK_MIN = 0.94;
const RISE_MIN = 1.06;

// Sizing and exits.
const SIZE_BASE_SOL = 0.3;
const SIZE_MAX_SOL = 0.42;
const SIZE_MIN_SOL = 0.035;
const PROBE_SOL = 0.028;
const TAKE_ALL = 0.9;
const BANK_AT = 0.4;
const TRAIL_ARM = 0.3;
const TRAIL_BACK = 0.2;
const STOP = -0.2;
const STALE_SLOTS = 2_400;
const STALE_GAIN = 0.07;
const MAX_HOLD_SLOTS = 4_200;
const PROBE_TAKE = 0.08;
const PROBE_STOP = -0.08;
const PROBE_HOLD = 420;
const BUY_SLIP_BPS = 1_100;
const SELL_SLIP_BPS = 1_400;

interface Print {
  buy: boolean;
  sol: number;
}

interface Watch {
  first: number;
  peak: number;
  last: number;
  buyers: Set<string>;
  tape: Print[];
  prices: number[];
}

interface Held {
  since: number;
  peakGain: number;
  banked: boolean;
  probe: boolean;
}

const watch = new Map<string, Watch>();
const held = new Map<string, Held>();
const touched = new Set<string>();
const done = new Set<string>();
const attempts = new Map<string, number>();
const probeQueued = new Set<string>();
let startSlot: number | null = null;

function spot(quote: bigint, token: bigint): number {
  return token === 0n ? 0 : Number(quote) / Number(token);
}

function medianOf(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Tape {
  buySol: number;
  sellSol: number;
  buys: number;
  sells: number;
  medBuy: number;
}

function tapeOf(w: Watch): Tape {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  const sizes: number[] = [];
  for (const p of w.tape.slice(-TAPE_LEN)) {
    if (p.buy) {
      buySol += p.sol;
      buys++;
      sizes.push(p.sol);
    } else {
      sellSol += p.sol;
      sells++;
    }
  }
  return { buySol, sellSol, buys, sells, medBuy: medianOf(sizes) };
}

function exitSol(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  return ((vq * tokens) / (vt + tokens)) * 0.9875 / LAMPORTS;
}

function gainOf(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const value = exitSol(state, mint);
  if (!pos || value === null) return null;
  const cost = Number(pos.cost_lamports) / LAMPORTS;
  return cost > 0 ? value / cost - 1 : null;
}

function ingest(batch: Batch): Set<string> {
  const active = new Set<string>();
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      watch.set(ev.mint, {
        first: px,
        peak: px,
        last: px,
        buyers: new Set(),
        tape: [],
        prices: px > 0 ? [px] : [],
      });
    } else if (ev.event === 'TradeEvent') {
      active.add(ev.mint);
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      let w = watch.get(ev.mint);
      if (!w) {
        w = { first: px, peak: px, last: px, buyers: new Set(), tape: [], prices: [] };
        watch.set(ev.mint, w);
      }
      if (px > 0) {
        if (w.first <= 0) w.first = px;
        w.last = px;
        if (px > w.peak) w.peak = px;
        w.prices.push(px);
        if (w.prices.length > 140) w.prices.splice(0, w.prices.length - 140);
      }
      if (ev.is_buy) w.buyers.add(ev.user);
      w.tape.push({ buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / LAMPORTS });
      if (w.tape.length > 180) w.tape.splice(0, w.tape.length - 180);
    }
  }
  for (const fill of batch.fills) {
    if (fill.status !== 'filled' || fill.side !== 'buy') continue;
    touched.add(fill.mint);
    if (!held.has(fill.mint)) {
      held.set(fill.mint, {
        since: fill.slot,
        peakGain: 0,
        banked: false,
        probe: probeQueued.has(fill.mint),
      });
    }
    probeQueued.delete(fill.mint);
  }
  return active;
}

function pendingSide(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingSide(state, 'sell');
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let meta = held.get(mint);
    if (!meta) {
      meta = { since: batch.slot, peakGain: 0, banked: false, probe: false };
      held.set(mint, meta);
    }
    const gain = gainOf(state, mint);
    if (gain === null) continue;
    if (gain > meta.peakGain) meta.peakGain = gain;
    const age = batch.slot - meta.since;
    const w = watch.get(mint);
    const tape = w ? tapeOf(w) : null;
    const flipped = tape !== null && age > 140 && tape.sellSol > 2.2 * tape.buySol + 0.2 && gain < 0.05;

    let fraction = 0;
    if (meta.probe) {
      if (gain >= PROBE_TAKE || gain <= PROBE_STOP || age >= PROBE_HOLD || flipped) fraction = 1;
    } else if (gain >= TAKE_ALL || gain <= STOP || flipped) {
      fraction = 1;
    } else if (meta.peakGain >= TRAIL_ARM && gain <= meta.peakGain - TRAIL_BACK) {
      fraction = 1;
    } else if (age >= MAX_HOLD_SLOTS) {
      fraction = 1;
    } else if (age >= STALE_SLOTS && gain < STALE_GAIN) {
      fraction = 1;
    } else if (!meta.banked && gain >= BANK_AT) {
      fraction = 0.5;
      meta.banked = true;
    }
    if (fraction <= 0) continue;
    const tokens =
      fraction >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(fraction * 100))) / 100n;
    if (tokens <= 0n) continue;
    if (fraction >= 1) done.add(mint);
    orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: SELL_SLIP_BPS });
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint)) held.delete(mint);
  }
  return orders;
}

function recentRise(w: Watch): number {
  if (w.prices.length < 6) return 1;
  const back = w.prices[Math.max(0, w.prices.length - 18)];
  return back > 0 ? w.last / back : 1;
}

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
  probe: boolean;
}

function candidates(state: BotState, batch: Batch, active: Set<string>, progress: number): Candidate[] {
  const buying = pendingSide(state, 'buy');
  const out: Candidate[] = [];
  const target = Math.floor(24 * Math.min(1, progress / 0.8));
  const needProbes = progress > 0.12 && touched.size + buying.size < target;

  for (const mint of active) {
    if (state.positions.has(mint) || buying.has(mint) || done.has(mint)) continue;
    if ((attempts.get(mint) ?? 0) >= 2) continue;
    const curve = state.curves.get(mint);
    const w = watch.get(mint);
    if (!curve || !w || curve.complete || w.last <= 0 || w.first <= 0) continue;
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    if (capSol < SIZE_MIN_SOL) continue;
    const tape = tapeOf(w);
    const run = w.last / w.first;
    const nearPeak = w.peak > 0 ? w.last / w.peak : 0;
    const age = curve.created_slot === null ? null : batch.slot - curve.created_slot;

    const strong =
      age !== null &&
      age >= AGE_MIN &&
      age <= AGE_MAX &&
      reserveSol >= RESERVE_MIN_SOL &&
      reserveSol <= RESERVE_MAX_SOL &&
      curve.trades >= TRADES_MIN &&
      w.buyers.size >= BUYERS_MIN &&
      tape.buySol >= TAPE_BUY_MIN_SOL &&
      tape.buySol >= BUY_SELL_MIN * (tape.sellSol + 0.05) &&
      tape.buys / Math.max(1, tape.buys + tape.sells) >= BUY_SHARE_MIN &&
      tape.medBuy >= MEDIAN_BUY_MIN &&
      run >= RUN_MIN &&
      run <= RUN_MAX &&
      nearPeak >= NEAR_PEAK_MIN &&
      recentRise(w) >= RISE_MIN;

    if (strong) {
      const score =
        Math.log1p(tape.buySol) +
        Math.min(1.6, tape.buySol / (tape.sellSol + 0.1)) * 0.45 +
        Math.min(1, w.buyers.size / 45) * 0.55 +
        Math.min(1, run - 1) * 0.35;
      const sizeSol = Math.min(SIZE_MAX_SOL, SIZE_BASE_SOL * (0.78 + score * 0.16), capSol * 0.92);
      if (sizeSol >= SIZE_MIN_SOL) out.push({ mint, score, sizeSol, probe: false });
      continue;
    }

    if (
      needProbes &&
      !touched.has(mint) &&
      reserveSol >= 5 &&
      reserveSol <= RESERVE_MAX_SOL &&
      curve.trades >= 16 &&
      w.buyers.size >= 9 &&
      tape.buySol >= tape.sellSol &&
      nearPeak >= 0.9 &&
      run >= 1.0 &&
      run <= 3.0
    ) {
      const sizeSol = Math.min(PROBE_SOL, capSol * 0.92);
      if (sizeSol >= 0.016) out.push({ mint, score: -1 + Math.log1p(tape.buySol) * 0.1, sizeSol, probe: true });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

await runBot({
  onBatch(state, batch) {
    if (startSlot === null) startSlot = batch.slot;
    const progress = Math.min(1, Math.max(0, (batch.slot - startSlot) / WINDOW_SLOTS));
    const active = ingest(batch);
    const orders: OrderInput[] = exits(state, batch);

    if (progress < 0.96) {
      const free = state.hello.caps.max_open_positions - state.committedPositionCount();
      const wanted = Math.min(2, free);
      if (wanted > 0) {
        let budget = Math.max(0, Number(state.freeCashLamports()) / LAMPORTS - 0.5);
        let placed = 0;
        for (const c of candidates(state, batch, active, progress)) {
          if (placed >= wanted) break;
          if (c.sizeSol > budget) continue;
          budget -= c.sizeSol;
          placed++;
          attempts.set(c.mint, (attempts.get(c.mint) ?? 0) + 1);
          if (c.probe) probeQueued.add(c.mint);
          orders.push({
            side: 'buy',
            mint: c.mint,
            quote_lamports: BigInt(Math.round(c.sizeSol * LAMPORTS)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
