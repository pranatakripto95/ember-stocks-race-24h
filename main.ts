// Ember Tide — a breadth-confirmed slow-trend bot for tokenized US stocks.
//
// Idea (own design, not a kit baseline): 1-minute bars of xStocks are mostly
// noise — the ETFs move ~1-2 bps a minute, NVDA/TSLA ~5-9 bps — while a full
// round trip costs ~42 bps in fees, slippage and impact. So this bot trades
// rarely and only when the whole market agrees: it enters only when at least
// two of the four symbols are in a multi-hour uptrend, buys in five tranches
// of 9% (a probe, then adds on confirmation), banks half the position at +100 bps,
// and lets the rest ride under a peak-trailing exit with a hard stop. It never
// chases 1-minute crosses, never rebalances on a clock, and never enters in
// the last hour of the window, when a new position has no time to pay its
// round-trip cost before the final flatten.
//
// Protocol: agent-fun/bars-replay/v1, via the kit SDK shim in vendor/.
// Deterministic: no clock, no environment, no randomness; every decision is
// a pure function of the closes seen so far and the account the harness sent.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 200;
const TRANCHE_BPS = 900; // 9% of equity per tranche, five tranches max
const MAX_TRANCHES = 5;
const PARTIAL_GAIN_BPS = 100; // bank half the position at +100 bps
const SECOND_PARTIAL_GAIN_BPS = 200; // bank half of what is left at +200 bps
const COOLDOWN_BARS = 10; // bars to wait after a full exit before re-entering
const LAST_ENTRY_SEQ = 1380; // no new entries in the final hour
const LOOKBACK_LONG = 180; // 3h trend
const LOOKBACK_SHORT = 60; // 1h trend
const SMA_FAST = 30;
const SMA_SLOW = 120;

// Per-symbol tuning, scaled to each asset's own 1-minute volatility:
// NVDA/TSLA jump around far more than the ETFs, so they need wider
// thresholds and wider trails, or they would be shaken out by noise.
interface Tune {
  entryLongBps: number; // 180-bar return needed to enter
  entryShortBps: number; // 60-bar return needed to enter
  addBps: number; // rise above first entry close needed for tranche 2
  trailBps: number; // peak-trailing exit distance
  breakBps: number; // 60-bar return that, with price under SMA30, exits
  stopBps: number; // hard stop below cost
}
const TUNING: Record<string, Tune> = {
  NVDAX: { entryLongBps: 60, entryShortBps: 20, addBps: 35, trailBps: 120, breakBps: -40, stopBps: 150 },
  TSLAX: { entryLongBps: 60, entryShortBps: 20, addBps: 35, trailBps: 100, breakBps: -40, stopBps: 150 },
  QQQX: { entryLongBps: 30, entryShortBps: 10, addBps: 25, trailBps: 60, breakBps: -20, stopBps: 120 },
  SPYX: { entryLongBps: 30, entryShortBps: 10, addBps: 25, trailBps: 50, breakBps: -20, stopBps: 120 },
};
const DEFAULT_TUNE: Tune = { entryLongBps: 40, entryShortBps: 15, addBps: 30, trailBps: 80, breakBps: -30, stopBps: 140 };

interface SymState {
  closes: number[]; // closes in bar order, as floats (ratios only)
  peak: number; // highest close since the current position opened
  tranches: number; // 0..5 tranches currently held
  firstClose: number; // close at the tranche-1 decision
  firstSeq: number; // seq of the tranche-1 decision
  tookPartial: boolean;
  tookSecond: boolean; // second scale-out already taken on this position
  cooldownUntil: number; // seq before which this symbol may not re-enter
}

const syms = new Map<string, SymState>();

function tune(symbol: string): Tune {
  return TUNING[symbol] ?? DEFAULT_TUNE;
}

function get(symbol: string): SymState {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = { closes: [], peak: 0, tranches: 0, firstClose: 0, firstSeq: -1e9, tookPartial: false, tookSecond: false, cooldownUntil: -1 };
    syms.set(symbol, s);
  }
  return s;
}

/** Return in bps of the close now vs `bars` closes ago, or null without history. */
function retBps(closes: number[], bars: number): number | null {
  if (closes.length <= bars) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - bars];
  if (then <= 0) return null;
  return ((now / then) - 1) * 10000;
}

function sma(closes: number[], span: number): number | null {
  if (closes.length < span) return null;
  let sum = 0;
  for (let i = closes.length - span; i < closes.length; i++) sum += closes[i];
  return sum / span;
}

/** A pullback worth buying: price dipped at least half a trail below its
 *  peak since entry, but still above the 2h average with the 3h trend up. */
function dipBuy(s: SymState, symbol: string, closeNum: number): boolean {
  const t = tune(symbol);
  const slow = sma(s.closes, SMA_SLOW);
  const rLong = retBps(s.closes, LOOKBACK_LONG);
  if (slow === null || rLong === null || s.peak <= 0) return false;
  const dipBps = t.trailBps / 2;
  return closeNum < s.peak * (1 - dipBps / 10000) && closeNum > slow && rLong > t.entryLongBps;
}

/** Whether this symbol is in a slow uptrend right now. */
function trendingUp(symbol: string): boolean {
  const s = get(symbol);
  const t = tune(symbol);
  const rLong = retBps(s.closes, LOOKBACK_LONG);
  const rShort = retBps(s.closes, LOOKBACK_SHORT);
  const slow = sma(s.closes, SMA_SLOW);
  const fast = sma(s.closes, SMA_FAST);
  const close = s.closes[s.closes.length - 1];
  if (rLong === null || rShort === null || slow === null || fast === null || close === undefined) return false;
  return rLong > t.entryLongBps && rShort > t.entryShortBps && close > slow && fast > slow;
}

/** A solo trend so strong it needs no breadth confirmation: the 3h return
 *  is more than 2.5x the normal entry bar and the 1h return is still up. */
function strongSolo(symbol: string): boolean {
  const s = get(symbol);
  const t = tune(symbol);
  const rLong = retBps(s.closes, LOOKBACK_LONG);
  const rShort = retBps(s.closes, LOOKBACK_SHORT);
  const slow = sma(s.closes, SMA_SLOW);
  const close = s.closes[s.closes.length - 1];
  if (rLong === null || rShort === null || slow === null || close === undefined) return false;
  return rLong > t.entryLongBps * 2.5 && rShort > t.entryShortBps && close > slow;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Fold this batch's closes into history first; every signal reads them.
    for (const bar of batch.bars) {
      const s = get(bar.symbol);
      s.closes.push(Number(bar.c));
    }
    if (state.warmingUp) return [];

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let spendPlanned = 0n;

    // Breadth: how many symbols are in a slow uptrend. Entries need the
    // market to agree, not one noisy ticker.
    let breadth = 0;
    for (const { symbol } of state.hello.symbols) {
      if (trendingUp(symbol)) breadth++;
    }

    // --- Exits first: a symbol exited here is not bought back this batch.
    const exited = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = get(symbol);
      const t = tune(symbol);
      const close = state.close(symbol);
      if (close === null) continue;
      const closeNum = Number(close);
      if (closeNum > s.peak) s.peak = closeNum;
      const value = state.value(symbol, held.qty);
      const rShort = retBps(s.closes, LOOKBACK_SHORT);
      const fast = sma(s.closes, SMA_FAST);
      // Gain/loss vs cost in bps, exact in integers: value*10000/cost - 10000.
      const gainBps = held.cost > 0n ? Number((value * 10000n) / held.cost) - 10000 : 0;
      const trailHit = s.peak > 0 && closeNum < s.peak * (1 - t.trailBps / 10000);
      const trendBroken = rShort !== null && rShort < t.breakBps && fast !== null && closeNum < fast;
      const stopHit = gainBps <= -t.stopBps;
      if (trailHit || trendBroken || stopHit) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        s.tranches = 0;
        s.tookPartial = false;
        s.tookSecond = false;
        s.peak = 0;
        s.cooldownUntil = batch.seq + COOLDOWN_BARS;
        exited.add(symbol);
        continue;
      }
      // Scale out in two steps — half at +100 bps, half of what is left at
      // +200 bps — and let the remainder ride under the trail.
      const partialAt = !s.tookPartial && gainBps >= PARTIAL_GAIN_BPS
        ? PARTIAL_GAIN_BPS
        : s.tookPartial && !s.tookSecond && gainBps >= SECOND_PARTIAL_GAIN_BPS
          ? SECOND_PARTIAL_GAIN_BPS
          : 0;
      if (partialAt > 0) {
        const half = held.qty / 2n;
        if (half > 0n && state.value(symbol, half) >= minNotional) {
          orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS });
          if (partialAt === PARTIAL_GAIN_BPS) s.tookPartial = true;
          else s.tookSecond = true;
        }
      }
    }

    // --- Entries: probe tranche, then an add on confirmation.
    // A symbol may also enter alone when its own trend is very strong.
    const solo = new Set<string>();
    for (const { symbol } of state.hello.symbols) {
      if (strongSolo(symbol)) solo.add(symbol);
    }
    if (batch.seq <= LAST_ENTRY_SEQ + state.warmupBars && (breadth >= 2 || solo.size > 0)) {
      for (const { symbol } of state.hello.symbols) {
        if (exited.has(symbol)) continue;
        // Never buy a symbol this batch if it just scaled out on it.
        if (orders.some((o) => o.symbol === symbol && o.side === 'sell')) continue;
        if (orders.length >= caps.max_orders_per_bar) break;
        const s = get(symbol);
        const t = tune(symbol);
        if (batch.seq < s.cooldownUntil) continue;
        const held = state.positions.get(symbol);
        const close = state.close(symbol);
        if (close === null) continue;
        const closeNum = Number(close);
        // Flat bars carry no momentum information; never enter on one.
        const bar = batch.bars.find((b) => b.symbol === symbol);
        if (bar !== undefined && bar.o === bar.c) continue;
        if (!trendingUp(symbol) && !solo.has(symbol)) continue;
        if (held === undefined) {
          // Tranche 1: a 9% probe.
          const notional = (state.equity * BigInt(TRANCHE_BPS)) / BPS;
          const capped = notional > state.cash - spendPlanned ? state.cash - spendPlanned : notional;
          if (capped < minNotional) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
          spendPlanned += capped;
          s.tranches = 1;
          s.firstClose = closeNum;
          s.firstSeq = batch.seq;
          s.peak = closeNum;
          s.tookPartial = false;
          s.tookSecond = false;
        } else if (s.tranches >= 1 && s.tranches < MAX_TRANCHES && batch.seq - s.firstSeq >= 10 && (closeNum > s.firstClose * (1 + (t.addBps * s.tranches) / 10000) || dipBuy(s, symbol, closeNum))) {
          // Add a tranche: the trend confirmed by rising a further step above
          // the first entry (one step per tranche already held), or a dip
          // inside an intact uptrend bought back cheaper; add 9% more.
          const notional = (state.equity * BigInt(TRANCHE_BPS)) / BPS;
          const capped = notional > state.cash - spendPlanned ? state.cash - spendPlanned : notional;
          if (capped < minNotional) continue;
          // Keep the whole position under the 50%-of-equity cap.
          const posValue = state.value(symbol, held.qty);
          const maxPos = (state.equity * BigInt(caps.max_weight_bps)) / BPS;
          if (posValue + capped > maxPos) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: capped, max_slippage_bps: MAX_SLIPPAGE_BPS });
          spendPlanned += capped;
          s.tranches += 1;
          if (closeNum > s.peak) s.peak = closeNum;
        }
      }
    }

    return orders;
  },
});
