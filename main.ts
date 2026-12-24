// Solana 1H Bar Paper Sprint bot (paper capital only, bars-replay/v1).
//
// Idea, in one paragraph: the final window is only 72 hourly bars and the
// prize bar is an equal-weight buy-and-hold of the whole universe, so the
// bot (1) opens a small equal-weight starter basket (30% of equity) on the
// first tradable bar so it is never fully in cash during an early move and
// always clears the minimum-trades guardrail, then (2) every 12 bars
// rotates into the top 5 symbols by a blended momentum score, but only
// those whose score is clearly positive (> 0.5%); everything else goes to
// cash, which is how it beats buy-and-hold in a falling window. Between
// rebalances a 3% trailing stop (6% hard stop versus average cost) cuts a
// position that breaks down hourly instead of waiting for the next rotation.
//
// Score(symbol) = 0.6 * return(6 bars) + 0.4 * return(24 bars)
//               + 0.5 * (close / mean(close, 24 bars) - 1)
//               - 0.3 * stdev(hourly log returns, 24 bars) * sqrt(24)
// The volatility term keeps the bot from chasing the noisiest memecoin
// spike; the trend term prefers symbols already above their own average.
//
// Sizing: each target symbol is topped up toward 19.2% of equity (5 x 19.2%
// = 96% invested at most, under the 25% per-symbol cap). Sells are sent
// first and the buys on the next bar, because a sell's proceeds never fund
// a buy in the same reply. Fully deterministic: no clock, no randomness,
// no environment, no network.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_FRACTION = 0.3;
const FIRST_REBALANCE = 12; // bars after the first tradable bar
const REBALANCE_EVERY = 12;
const TOP_K = 5;
const SCORE_THRESHOLD = 0.005;
const TARGET_WEIGHT = 0.192;
const TRAILING_STOP = 0.03;
const HARD_STOP = 0.06;
const MAX_SLIPPAGE_BPS = 2000;

/** Close history per symbol, as plain numbers (price_scale applied). */
const closes = new Map<string, number[]>();
/** Highest close seen while a position is held, per symbol. */
const peakClose = new Map<string, number>();
/** Target symbols whose buys wait for the bar after the sells. */
let pendingBuys: string[] | null = null;
let started = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const raw = state.close(symbol);
    const list = closes.get(symbol) ?? [];
    list.push(raw === null ? NaN : Number(raw) / 10 ** price_scale);
    closes.set(symbol, list);
  }
}

function ret(list: number[], bars: number): number | null {
  const now = list[list.length - 1];
  const then = list[list.length - 1 - bars];
  if (now === undefined || then === undefined || !(now > 0) || !(then > 0)) return null;
  return now / then - 1;
}

function score(symbol: string): number | null {
  const list = closes.get(symbol) ?? [];
  const r6 = ret(list, 6);
  if (r6 === null) return null;
  const r24 = ret(list, 24) ?? r6;
  const window = list.slice(-24).filter((x) => x > 0);
  if (window.length < 6) return null;
  const mean = window.reduce((a, b) => a + b, 0) / window.length;
  const trend = window[window.length - 1] / mean - 1;
  const hourly: number[] = [];
  for (let i = 1; i < window.length; i++) hourly.push(Math.log(window[i] / window[i - 1]));
  const m = hourly.reduce((a, b) => a + b, 0) / hourly.length;
  const vol = Math.sqrt(hourly.reduce((a, b) => a + (b - m) ** 2, 0) / hourly.length);
  return 0.6 * r6 + 0.4 * r24 + 0.5 * trend - 0.3 * vol * Math.sqrt(24);
}

/** Buy orders topping each target up toward TARGET_WEIGHT of equity. */
function buyOrders(state: BarsState, targets: string[]): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wants: { symbol: string; want: number }[] = [];
  for (const symbol of targets) {
    if (state.close(symbol) === null) continue;
    const held = state.positions.get(symbol);
    const heldValue = held ? Number(state.value(symbol, held.qty)) : 0;
    const room = Number(state.weightRoom(symbol));
    const want = Math.min(equity * TARGET_WEIGHT - heldValue, room);
    // Skip dust top-ups: they only pay fees and impact.
    if (want > equity * 0.03 && want >= minNotional) wants.push({ symbol, want });
  }
  const totalWant = wants.reduce((a, w) => a + w.want, 0);
  const cash = Number(state.cash);
  if (totalWant <= 0 || cash < minNotional) return [];
  const scale = Math.min(1, (cash * 0.995) / totalWant);
  const orders: OrderInput[] = [];
  for (const { symbol, want } of wants) {
    const notional = BigInt(Math.floor(want * scale));
    if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;

    // Track peaks and apply the hourly stops first.
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const list = closes.get(symbol) ?? [];
      const now = list[list.length - 1];
      if (!(now > 0)) continue;
      const peak = Math.max(peakClose.get(symbol) ?? now, now);
      peakClose.set(symbol, peak);
      const heldValue = Number(state.value(symbol, pos.qty));
      const cost = Number(pos.cost);
      if (now < peak * (1 - TRAILING_STOP) || (cost > 0 && heldValue < cost * (1 - HARD_STOP))) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
        peakClose.delete(symbol);
      }
    }
    if (orders.length > 0) {
      // A symbol just stopped out must not be bought straight back by a
      // rotation whose buys were deferred to this bar.
      if (pendingBuys !== null) {
        pendingBuys = pendingBuys.filter((symbol) => !stopped.has(symbol));
        if (pendingBuys.length === 0) pendingBuys = null;
      }
      return orders;
    }

    // Buys deferred from last bar's sells.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, targets);
    }

    // Starter basket on the first tradable bar.
    if (!started) {
      started = true;
      const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
      if (priced.length === 0 || state.positions.size > 0) return [];
      const slice = BigInt(Math.floor((Number(state.equity) * STARTER_FRACTION) / priced.length));
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) return [];
      return priced.map((symbol): OrderInput => ({
        side: 'buy',
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
    }

    // Rotation every REBALANCE_EVERY bars.
    if (rel < FIRST_REBALANCE || (rel - FIRST_REBALANCE) % REBALANCE_EVERY !== 0) return [];
    const scored = state.hello.symbols
      .map(({ symbol }) => ({ symbol, value: score(symbol) }))
      .filter((x): x is { symbol: string; value: number } => x.value !== null)
      .sort((a, b) => b.value - a.value || (a.symbol < b.symbol ? -1 : 1));
    const targets = scored.slice(0, TOP_K).filter((x) => x.value > SCORE_THRESHOLD).map((x) => x.symbol);

    const sells: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (!targets.includes(symbol)) {
        sells.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        peakClose.delete(symbol);
      }
    }
    if (sells.length > 0) {
      pendingBuys = targets;
      return sells;
    }
    return buyOrders(state, targets);
  },
});
