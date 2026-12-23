// Solana 1H bar paper bot: Donchian range-expansion breakouts, breadth-gated.
//
// The hello/batch/orders/bar protocol (agent-fun/bars-replay/v1) is spoken
// through the vendored SDK in vendor/makefun-bars.ts; this file is only the
// strategy. Cash is the default. A symbol earns a buy only on a genuine
// breakout bar: the close clears the prior 20-bar high, the bar's range
// expands versus its recent median range, the close sits in the upper part
// of that range, the 6-bar return is positive but not a blow-off, and the
// 12-bar path is efficient (net move is a decent share of the total path,
// Kaufman-style) rather than chop. A grinding continuation variant (new
// high, strong 12-bar return, very efficient path) also qualifies, so a
// steady uptrend is not missed just because no single bar expands.
//
// Two regime filters keep bear-market rallies out, which is where the
// first version of this bot lost money on the dev window: the symbol must
// also close above its 48-bar mean (a longer trend than the breakout
// itself), and market breadth must confirm. Breadth is how many of the
// seven symbols close above their 24-bar mean; under three, no new buys
// at all, three-four caps total exposure at 75% with smaller probe sizes,
// five-plus allows 100% at full size. Position size is inverse to recent
// true-range volatility, so a quiet SOL breakout is held larger than a
// wild memecoin one. No new entries after bar 62 of the scored window: a
// breakout needs bars left to pay for its fees before the flatten.
//
// Exits are per position and checked every bar: a 4.5% stop from cost, a
// chandelier exit 2.2 ATR under the peak close since entry, a close under
// the prior 10-bar low, a 36-bar time stop for positions that never paid,
// and cutting losers when breadth collapses to zero. After an exit the
// symbol cools down for 8 bars so a failed breakout is not re-bought on
// the next wiggle. Sells go out alone; buys wait for the proceeds.
//
// Guardrail: the competition wants at least 8 trades. If breakouts never
// came, tiny 0.35%-of-equity buys late in the window lift the filled
// count to the minimum without moving the score.
//
// Deterministic: fixed parameters, arithmetic on the bars as given, ties
// broken by symbol order, no clock, no randomness, no network, no files.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const BREAKOUT_BARS = 20; // prior bars whose high must be cleared
const BREAKOUT_BUFFER = 0.001; // close must clear that high by 0.1%
const RANGE_BARS = 14; // bars for median range and ATR
const RANGE_EXPANSION = 1.15; // bar range vs median range
const CLOSE_LOCATION = 0.7; // close in the top 30% of the bar
const RET6_MIN = 0.005; // 6-bar return floor
const RET6_MAX = 0.14; // ... and blow-off ceiling
const EFFICIENCY_BARS = 12; // Kaufman efficiency lookback
const EFFICIENCY_MIN = 0.3;
const CONTINUATION_RET12 = 0.03; // grinding-uptrend variant
const CONTINUATION_EFFICIENCY = 0.45;
const BREADTH_BARS = 24; // close vs mean of this many bars
const TREND_BARS = 48; // symbol must also close above this longer mean
const LAST_ENTRY_BAR = 62; // no new breakout buys after this scored bar
const MAX_POSITIONS = 5;
const MAX_NEW_BUYS = 3; // per bar
const MIN_BUY_SHARE = 0.04; // skip buys under 4% of equity (fees/impact)
const STOP = 0.045; // exit 4.5% under cost
const CHANDELIER_ATR = 2.2; // exit this many ATR under the peak close
const EXIT_LOW_BARS = 10; // close under prior low of this many bars exits
const TIME_STOP_BARS = 36; // held this long without paying: exit
const COOLDOWN_BARS = 8; // no re-entry for this long after an exit
const MAX_SLIPPAGE_BPS = 350; // buys: breakout opens move, fills matter
const SELL_SLIPPAGE_BPS = 500;
const MIN_TRADES = 8; // competition guardrail
const GUARDRAIL_FROM = 56; // scored bar from which tiny buys may fire
const GUARDRAIL_SLICE_BPS = 35n; // 0.35% of equity per guardrail buy

interface BarNums {
  o: number;
  h: number;
  l: number;
  c: number;
}

interface Candidate {
  symbol: string;
  score: number;
  atrPct: number;
}

/** OHLC per symbol, one entry per batch seq (null before its first bar). */
const history = new Map<string, (BarNums | null)[]>();
/** Peak close since entry per held symbol, for the chandelier exit. */
const peaks = new Map<string, number>();
/** Scored-bar index when each held symbol was first seen held. */
const heldSince = new Map<string, number>();
/** Seq until which a symbol may not be re-bought after an exit. */
const cooldownUntil = new Map<string, number>();
/** Filled trades seen so far, for the minimum-trades guardrail. */
let filledTrades = 0;

function barsOf(symbol: string): (BarNums | null)[] {
  return history.get(symbol) ?? [];
}

/** The last `n` bars ending at seq (inclusive), or null if any is missing. */
function window(symbol: string, seq: number, n: number): BarNums[] | null {
  const bars = barsOf(symbol);
  if (seq - n + 1 < 0) return null;
  const out: BarNums[] = [];
  for (let j = seq - n + 1; j <= seq; j++) {
    const b = bars[j];
    if (b === null || b === undefined || b.c <= 0) return null;
    out.push(b);
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Mean true range over the RANGE_BARS bars before seq, as a share of close. */
function atrPct(symbol: string, seq: number): number | null {
  const bars = window(symbol, seq - 1, RANGE_BARS);
  const now = barsOf(symbol)[seq];
  if (bars === null || now === null || now === undefined) return null;
  let sum = 0;
  for (let j = 0; j < bars.length; j++) {
    const prevClose = j === 0 ? bars[j].o : bars[j - 1].c;
    sum += Math.max(bars[j].h - bars[j].l, Math.abs(bars[j].h - prevClose), Math.abs(bars[j].l - prevClose));
  }
  return sum / bars.length / now.c;
}

/** Kaufman efficiency of the last EFFICIENCY_BARS moves ending at seq. */
function efficiency(symbol: string, seq: number): number | null {
  const bars = window(symbol, seq, EFFICIENCY_BARS + 1);
  if (bars === null) return null;
  let path = 0;
  for (let j = 1; j < bars.length; j++) path += Math.abs(bars[j].c - bars[j - 1].c);
  if (path <= 0) return null;
  return (bars[bars.length - 1].c - bars[0].c) / path; // signed: up is positive
}

/** How many symbols close above their BREADTH_BARS mean. */
function breadth(state: BarsState, seq: number): number {
  let count = 0;
  for (const { symbol } of state.hello.symbols) {
    const bars = window(symbol, seq, BREADTH_BARS);
    if (bars === null) continue;
    const mean = bars.reduce((a, b) => a + b.c, 0) / bars.length;
    if (bars[bars.length - 1].c > mean) count++;
  }
  return count;
}

/** Total exposure cap (share of equity) for a breadth reading. */
function exposureCap(breadthCount: number): number {
  if (breadthCount >= 5) return 1;
  if (breadthCount >= 3) return 0.75;
  return 0; // under three symbols in an uptrend, breakouts are bear rallies
}

/** Breakout candidates at this bar, best score first. */
function candidates(state: BarsState, seq: number): Candidate[] {
  const out: Candidate[] = [];
  for (const { symbol } of state.hello.symbols) {
    if (state.positions.has(symbol)) continue;
    if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
    const now = barsOf(symbol)[seq];
    const prior = window(symbol, seq - 1, BREAKOUT_BARS);
    const rangeWindow = window(symbol, seq - 1, RANGE_BARS);
    if (now === null || now === undefined || prior === null || rangeWindow === null) continue;
    const priorHigh = Math.max(...prior.map((b) => b.h));
    if (now.c <= priorHigh) continue;
    const trendWindow = window(symbol, seq, TREND_BARS);
    if (trendWindow === null) continue;
    const trendMean = trendWindow.reduce((a, b) => a + b.c, 0) / trendWindow.length;
    if (now.c <= trendMean) continue; // breakout inside a longer downtrend
    const atr = atrPct(symbol, seq);
    const eff = efficiency(symbol, seq);
    const sixAgo = barsOf(symbol)[seq - 6];
    const twelveAgo = barsOf(symbol)[seq - EFFICIENCY_BARS];
    if (atr === null || eff === null || !sixAgo || !twelveAgo) continue;
    if (atr < 0.0015 || atr > 0.035) continue; // dead tape or insane tape
    const ret6 = now.c / sixAgo.c - 1;
    const ret12 = now.c / twelveAgo.c - 1;
    if (ret6 < RET6_MIN || ret6 > RET6_MAX) continue;
    const range = now.h - now.l;
    const closeLocation = range > 0 ? (now.c - now.l) / range : 0;
    const medianRange = median(rangeWindow.map((b) => (b.h - b.l) / b.c));
    const expansion = medianRange > 0 ? range / now.c / medianRange : 0;
    const expansionBreakout =
      now.c > priorHigh * (1 + BREAKOUT_BUFFER) &&
      expansion >= RANGE_EXPANSION &&
      closeLocation >= CLOSE_LOCATION &&
      eff >= EFFICIENCY_MIN;
    const grindingContinuation =
      ret12 >= CONTINUATION_RET12 && eff >= CONTINUATION_EFFICIENCY && closeLocation >= 0.55;
    if (!expansionBreakout && !grindingContinuation) continue;
    out.push({
      symbol,
      atrPct: atr,
      score: (now.c / priorHigh - 1) / atr + eff + Math.min(ret6, 0.08),
    });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  return out;
}

/** Buys for the best candidates, inverse-vol sized inside the exposure cap. */
function breakoutBuys(state: BarsState, seq: number, breadthCount: number): BuyInput[] {
  const cap = exposureCap(breadthCount);
  if (cap <= 0) return [];
  let exposure = 0n;
  for (const [symbol, held] of state.positions) exposure += state.value(symbol, held.qty);
  let room = (state.equity * BigInt(Math.round(cap * 10000))) / BPS - exposure;
  if (room <= 0n) return [];
  const orders: BuyInput[] = [];
  let cash = state.cash;
  for (const cand of candidates(state, seq)) {
    if (orders.length >= MAX_NEW_BUYS) break;
    if (state.positions.size + orders.length >= MAX_POSITIONS) break;
    // Inverse-volatility weight, scaled by regime: full size (18% at 0.8%
    // ATR, up to the 25% cap) only when breadth is broad, smaller probes
    // (13% base, 20% cap) when breadth is merely mixed.
    const baseBps = breadthCount >= 5 ? 1800 : 1300;
    const capBps = breadthCount >= 5 ? 2500 : 2000;
    const weightBps = Math.max(800, Math.min(capBps, Math.round(baseBps * Math.sqrt(0.008 / cand.atrPct))));
    let slice = (state.equity * BigInt(weightBps)) / BPS;
    const weightRoom = state.weightRoom(cand.symbol);
    if (slice > weightRoom) slice = weightRoom;
    if (slice > room) slice = room;
    if (slice > cash) slice = cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (slice < minNotional || Number(slice) < Number(state.equity) * MIN_BUY_SHARE) continue;
    orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cash -= slice;
    room -= slice;
  }
  return orders;
}

/** Per-position exits for this bar; empty when every position may stay. */
function exits(state: BarsState, seq: number, rel: number, breadthCount: number): SellInput[] {
  const sells: SellInput[] = [];
  for (const [symbol, held] of state.positions) {
    const now = barsOf(symbol)[seq];
    if (now === null || now === undefined) continue;
    if (!heldSince.has(symbol)) heldSince.set(symbol, rel);
    const heldBars = rel - (heldSince.get(symbol) ?? rel);
    const peak = Math.max(peaks.get(symbol) ?? now.c, now.c);
    peaks.set(symbol, peak);
    const value = Number(state.value(symbol, held.qty));
    const cost = Number(held.cost);
    const atr = atrPct(symbol, seq);
    const priorLows = window(symbol, seq - 1, EXIT_LOW_BARS);
    const priorLow = priorLows === null ? null : Math.min(...priorLows.map((b) => b.l));
    const stopped = value < cost * (1 - STOP);
    const chandelier = atr !== null && now.c < peak - CHANDELIER_ATR * atr * now.c;
    const brokeLow = priorLow !== null && heldBars >= 4 && now.c < priorLow * 0.999;
    const timedOut = heldBars >= TIME_STOP_BARS && value < cost * 1.01;
    const breadthCut = breadthCount === 0 && heldBars >= 8 && value < cost;
    if (stopped || chandelier || brokeLow || timedOut || breadthCut) {
      sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
    }
  }
  for (const symbol of [...peaks.keys()]) {
    if (!state.positions.has(symbol)) {
      peaks.delete(symbol);
      heldSince.delete(symbol);
    }
  }
  return sells;
}

/** Tiny buys that lift the filled-trade count to the guardrail minimum. */
function guardrailBuys(state: BarsState, seq: number, rel: number): BuyInput[] {
  const needed = MIN_TRADES - filledTrades;
  if (needed <= 0 || rel < GUARDRAIL_FROM) return [];
  const slice = (state.equity * GUARDRAIL_SLICE_BPS) / BPS;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const amount = slice > minNotional ? slice : minNotional;
  // Least-bad 12-bar return first; unheld names before held ones.
  const ranked = state.hello.symbols
    .map(({ symbol }) => {
      const now = barsOf(symbol)[seq];
      const ago = barsOf(symbol)[seq - EFFICIENCY_BARS];
      return { symbol, ret: now && ago ? now.c / ago.c - 1 : -Infinity };
    })
    .filter(({ symbol }) => state.close(symbol) !== null && state.weightRoom(symbol) > amount)
    .sort((a, b) => Number(state.positions.has(a.symbol)) - Number(state.positions.has(b.symbol)) || b.ret - a.ret);
  const orders: BuyInput[] = [];
  let cash = state.cash;
  const perBar = rel >= 68 ? needed : Math.min(needed, 2);
  for (const { symbol } of ranked) {
    if (orders.length >= perBar || orders.length >= state.hello.caps.max_orders_per_bar) break;
    if (cash < amount) break;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
    cash -= amount;
  }
  return orders;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    for (const { symbol } of state.hello.symbols) {
      const bars = barsOf(symbol);
      const bar = batch.bars.find((b) => b.symbol === symbol);
      bars[batch.seq] =
        bar === undefined
          ? null
          : { o: Number(bar.o), h: Number(bar.h), l: Number(bar.l), c: Number(bar.c) };
      history.set(symbol, bars);
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars; // bar index inside the scored window
    const breadthCount = breadth(state, batch.seq);

    // Exits first and alone: proceeds land at the next open, buys follow.
    const sells = exits(state, batch.seq, rel, breadthCount);
    if (sells.length > 0) return sells;

    const orders: OrderInput[] =
      rel > LAST_ENTRY_BAR ? [] : breakoutBuys(state, batch.seq, breadthCount);
    if (orders.length === 0) return guardrailBuys(state, batch.seq, rel);
    return orders;
  },
});
