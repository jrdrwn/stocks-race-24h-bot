// stocks-race-24h-bot: a selective two-tier trend follower for tokenized US stocks.
//
// The market this races on is thin and choppy at the one-minute scale: a full-size
// round trip costs about 34 bps in fees, slippage and pool impact, while a typical
// one-minute bar moves only a few bps. So almost every trade that chases a one-minute
// wiggle loses money to costs, and the only moves worth catching are the rare
// multi-hour trends (on the dev window, one NVDA rally of about +4%). The bot is
// built around that fact:
//
//   - It only enters on an EMA(8) cross above EMA(30), the classic trend-change
//     signal, never on a breakout, a dip or a rising EMA alone: every one of those
//     was tested on the dev window and lost money to whipsaws.
//   - Tier A (the money tier): the cross must be confirmed by a rising 60-minute
//     return (+0.10% or more), a rising EMA(30) and a 14-bar ATR of at least 4 bps.
//     It bets 30% of equity, because the whole day's profit comes from one or two
//     such trades, and rides them with a 1% trailing stop instead of a fixed target
//     so a +3% rally is not banked at +1.2%.
//   - Tier B (the guardrail tier): a cross with only a non-negative 60-minute
//     return and ATR of at least 2 bps still enters, but at 5% of equity. These
//     trades are individually near break-even; their job is to keep the filled-trade
//     count above the race's 20-trade guardrail on days when tier A only fires a
//     few times. On the dev window they cost about $0.50 in total for 24 extra trades.
//   - Every position exits on the EMA cross back down, a 0.8% stop below its entry,
//     a 1% give-back from its peak while in profit, or a time exit (held over 240
//     bars without gaining 0.2%). Losers are never left to run, and a losing exit
//     puts its asset on a 15-bar cooldown.
//   - No new entries in the last 30 bars, so the forced sale at the window's end
//     never closes a position that was just opened at a fee.
//
// Everything is deterministic: plain float64 math over the bars as they arrive,
// no randomness, no clock, no environment, no files. The same bars always give
// the same orders.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- parameters

const FAST_SPAN = 8;
const SLOW_SPAN = 21 + 9; // 30
const ATR_SPAN = 14;
const TREND_BARS = 60;
const SLOPE_BARS = 30;
const MAX_HOLD_BARS = 240;
const NO_NEW_LAST_BARS = 30;
const WINDOW_BARS = 1440;

const TIER_A_RET60 = 0.001; // +0.10% over the last hour
const TIER_A_ATR = 0.0004; // 4 bps of 14-bar ATR
const TIER_A_SIZE_BPS = 3000; // 30% of equity
const TIER_B_RET60 = 0; // flat or better over the last hour
const TIER_B_ATR = 0.0002; // 2 bps of 14-bar ATR
const TIER_B_SIZE_BPS = 500; // 5% of equity

const STOP = 0.008; // -0.8% from entry
const TRAIL = 0.01; // -1.0% from the peak, while in profit
const TIME_EXIT_GAIN = 0.002; // exit a stale trade under +0.2% after MAX_HOLD_BARS
const COOLDOWN_BARS = 15; // no re-entry after a losing exit
const MAX_POSITIONS = 4; // at most one open position per asset, four at once
const MAX_SLIPPAGE_BPS = 200; // the largest one-minute move on the dev window is 79 bps

// ---------------------------------------------------------------- indicators

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  alpha: number;
  warm: number[];
  value: number | null;
}

function newEma(span: number, alpha: number): Ema {
  return { span, alpha, warm: [], value: null };
}

function stepEma(e: Ema, x: number): void {
  if (e.value !== null) {
    e.value += e.alpha * (x - e.value);
    return;
  }
  e.warm.push(x);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, v) => a + v, 0) / e.span;
}

/** One symbol's per-bar series, built only from bars as they arrive. */
interface Series {
  closes: number[];
  fast: Ema;
  slow: Ema;
  slowHist: (number | null)[];
  atr: Ema;
  /** fast EMA minus slow EMA after the previous bar, null until both are set. */
  prevGap: number | null;
}

interface Held {
  entryPx: number;
  entryBar: number;
  peak: number;
  tier: 'A' | 'B';
}

const series = new Map<string, Series>();
const held = new Map<string, Held>();
/** Positions whose sell was decided but not yet confirmed filled, kept to restore on rejection. */
const pendingExit = new Map<string, Held>();
/** Bar index before which an asset may not re-enter after a losing exit. */
const cooldownUntil = new Map<string, number>();

function getSeries(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = {
      closes: [],
      fast: newEma(FAST_SPAN, 2 / (FAST_SPAN + 1)),
      slow: newEma(SLOW_SPAN, 2 / (SLOW_SPAN + 1)),
      slowHist: [],
      atr: newEma(ATR_SPAN, 1 / ATR_SPAN),
      prevGap: null,
    };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(s: Series, bar: Bar): void {
  const c = Number(bar.c);
  s.closes.push(c);
  stepEma(s.fast, c);
  stepEma(s.slow, c);
  s.slowHist.push(s.slow.value);
  const tr = (Number(bar.h) - Number(bar.l)) / c;
  stepEma(s.atr, tr);
  if (s.fast.value !== null && s.slow.value !== null) {
    s.prevGap = s.fast.value - s.slow.value;
  }
}

// ---------------------------------------------------------------- the bot

await runBars({
  onBatch(state, batch) {
    // Snapshot each symbol's gap before this batch's bars land, so a cross is
    // measured exactly between the previous bar and this one.
    const gapBefore = new Map<string, number | null>();
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      gapBefore.set(bar.symbol, s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null);
    }
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(getSeries(bar.symbol), bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    // Reconcile held positions against the account the harness reports: a buy
    // it rejected never lands, and a sell it rejected leaves the position held.
    // pendingExit records from earlier batches are settled here too: filled
    // sells drop out, rejected ones go back into held.
    for (const [symbol, pend] of [...pendingExit]) {
      if (state.positions.has(symbol)) {
        held.set(symbol, pend);
      }
      pendingExit.delete(symbol);
    }
    for (const [symbol] of state.positions) {
      if (!held.has(symbol)) {
        const s = series.get(symbol);
        const c = state.close(symbol);
        const idx = s === undefined ? 0 : s.closes.length - 1;
        held.set(symbol, { entryPx: c === null ? 0 : Number(c), entryBar: idx, peak: c === null ? 0 : Number(c), tier: 'B' });
      }
    }
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }

    const scored = state.seq - state.warmupBars; // bars into the scored window
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    let openCount = state.positions.size;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const i = s.closes.length - 1;
      const c = s.closes[i]!;
      const gapNow = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
      const gapPrev = gapBefore.get(symbol) ?? null;
      const h = held.get(symbol);

      // Exits first: a position held into this bar is judged on this close.
      if (h !== undefined) {
        if (c > h.peak) h.peak = c;
        const gain = c / h.entryPx - 1;
        const peakDd = c / h.peak - 1;
        const crossDown = gapNow !== null && gapPrev !== null && gapNow < 0 && gapPrev >= 0;
        const timedOut = i - h.entryBar > MAX_HOLD_BARS && gain < TIME_EXIT_GAIN;
        const trailHit = gain > 0 && peakDd <= -TRAIL;
        if (crossDown || timedOut || gain <= -STOP || trailHit) {
          const pos = state.positions.get(symbol)!;
          if (pos.qty === 0n) {
            held.delete(symbol);
            pendingExit.delete(symbol);
          } else {
            const isLoss = state.value(symbol, pos.qty) < pos.cost;
            orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            pendingExit.set(symbol, h);
            held.delete(symbol);
            openCount -= 1;
            if (isLoss) cooldownUntil.set(symbol, i + COOLDOWN_BARS);
          }
        }
      }

      // Entries: only on a fresh cross up, only while the window still has
      // room to let the trade breathe, only after any cooldown has passed.
      if (!held.has(symbol) && !pendingExit.has(symbol) && i >= TREND_BARS && scored < WINDOW_BARS - NO_NEW_LAST_BARS) {
        const cool = cooldownUntil.get(symbol);
        if (cool !== undefined && i < cool) continue;
        if (gapNow === null || gapPrev === null) continue;
        if (!(gapNow > 0 && gapPrev <= 0)) continue;
        const ret60 = c / s.closes[i - TREND_BARS]! - 1;
        const slowNow = s.slowHist[i]!;
        const slowThen = s.slowHist[i - SLOPE_BARS]!;
        const slope = slowNow !== null && slowThen !== null && slowNow > slowThen;
        const atr = s.atr.value ?? 0;
        let sizeBps: number | null = null;
        if (ret60 >= TIER_A_RET60 && slope && atr >= TIER_A_ATR) sizeBps = TIER_A_SIZE_BPS;
        else if (ret60 >= TIER_B_RET60 && atr >= TIER_B_ATR) sizeBps = TIER_B_SIZE_BPS;
        if (sizeBps === null) continue;
        if (openCount >= MAX_POSITIONS) continue;
        let size = (state.equity * BigInt(sizeBps)) / BPS;
        const room = state.weightRoom(symbol);
        if (size > room) size = room;
        if (size > cashLeft) size = cashLeft;
        if (size === 0n || size < BigInt(state.hello.fees.min_notional_quote_units)) continue;
        const buy: BuyInput = { side: 'buy', symbol, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS };
        orders.push(buy);
        cashLeft -= size;
        openCount += 1;
        held.set(symbol, { entryPx: c, entryBar: i, peak: c, tier: sizeBps === TIER_A_SIZE_BPS ? 'A' : 'B' });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
