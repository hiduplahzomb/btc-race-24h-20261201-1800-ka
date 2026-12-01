// btc-race-24h-20261201-1800-ka: mean-reversion bounce bot for CBBTC/USDC.
//
// Idea: buy sharp dips against the recent high, in small slices, and let each
// lot ride the bounce to a patient target. No static core: every lot is bought
// on a dip signal and sold on target / stop / wind-down, and the bot starts
// 100% in cash.
//
//   - Reference: the highest close of the last 120 bars (rolling max).
//   - Dip ladder: buy one $200 slice when the close is 30 / 60 / 90 bps below
//     that max (one slice per level per episode; the episode resets when the
//     price recovers to within 10 bps of the max). Max position $800.
//   - Bounce confirmation: only buy on a bar that closed up vs the prior bar,
//     so we do not catch a knife mid-fall.
//   - Trend filter: no buys when the 120-bar return is below -150 bps, or the
//     12-bar EMA sits more than 150 bps under the 60-bar EMA.
//   - Exits, per lot: sell when the close is 175 bps above the lot's fill
//     price (target >> the ~15 bps round-trip cost of a $200 slice).
//     Whole-position stop: sell all when the close is 150 bps under the
//     position's average fill price.
//   - Wind-down: no new buys from bar 1240; force-close everything from
//     bar 1290 (the window is 1440 one-minute bars).
//
// Everything is deterministic: no clock, no environment, no randomness. Time
// is bar time only (state.seq), prices come from the batches. All amounts are
// integers (quote units / raw price units); ratios use plain floats.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// ---- strategy parameters (bps unless noted) -------------------------------
const TOTAL_BARS = 1440; // 24h of 1-minute bars, per the competition rules
const NO_NEW_BAR = TOTAL_BARS - 200; // 1240: stop opening new positions
const FORCE_CLOSE_BAR = TOTAL_BARS - 150; // 1290: flatten everything
const ROLL_K = 120; // rolling-max lookback, bars
const LEVELS_BPS = [30, 60, 90]; // dip ladder, bps below the rolling max
const RESET_BPS = 10; // episode resets when within this of the rolling max
const SLICE_USDC = 200_000_000n; // $200 per slice, in micro-USDC
const MAX_POS_USDC = 800_000_000n; // $800 max position value, micro-USDC
const TARGET_BPS = 175; // per-lot take profit, bps above its fill price
const STOP_BPS = 150; // whole-position stop, bps under average fill price
const TREND_TOL_BPS = 60; // trend filter tolerance, bps
const MAX_SLIPPAGE_BPS = 300; // order cap vs the latest close
const EMA_FAST = 12;
const EMA_SLOW = 60;

interface Lot {
  qty: bigint;
  price: bigint; // fill price, raw price units
  bar: number;
}

const closes: number[] = []; // closes in USDC, oldest first
let emaFast = 0;
let emaSlow = 0;
let priceScale = 5; // set from hello
const lots: Lot[] = [];
const boughtLevels = new Set<number>();

function emaUpdate(prev: number, close: number, span: number): number {
  const a = 2 / (span + 1);
  return a * close + (1 - a) * prev;
}

function positionQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

function avgEntryPrice(): bigint {
  // Quantity-weighted average fill price of the open lots, raw price units.
  let sumQ = 0n;
  let sumQP = 0n;
  for (const lot of lots) {
    sumQ += lot.qty;
    sumQP += lot.qty * lot.price;
  }
  return sumQ === 0n ? 0n : sumQP / sumQ;
}

function sellAll(state: BarsState): OrderInput[] {
  const qty = positionQty(state);
  if (qty === 0n) return [];
  return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
}

await runBars({
  onHello(state) {
    const sym = state.symbols.get(SYMBOL);
    if (sym) priceScale = sym.price_scale;
  },

  onBatch(state, batch: Batch): OrderInput[] {
    // Fold this batch's fills into the lot book first (fills are priced at
    // this bar's open, decided on the previous batch).
    for (const fill of batch.fills) {
      if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        lots.push({ qty: BigInt(fill.qty), price: BigInt(fill.price), bar: fill.fill_bar });
      } else {
        let rem = BigInt(fill.qty);
        while (rem > 0n && lots.length > 0) {
          const take = lots[0].qty < rem ? lots[0].qty : rem;
          lots[0].qty -= take;
          rem -= take;
          if (lots[0].qty === 0n) lots.shift();
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // gap minute: no price, no decision
    const closeRaw = BigInt(bar.c);
    const close = Number(bar.c) / 10 ** priceScale;
    closes.push(close);
    if (closes.length === 1) {
      emaFast = close;
      emaSlow = close;
    } else {
      emaFast = emaUpdate(emaFast, close, EMA_FAST);
      emaSlow = emaUpdate(emaSlow, close, EMA_SLOW);
    }

    if (state.warmingUp) return []; // warm-up bars: history only, no orders

    const k = state.seq - state.warmupBars; // trading bar index, 0-based
    const qty = positionQty(state);
    if (qty === 0n) lots.length = 0;

    // Wind-down: flatten everything from the force-close bar on.
    if (k >= FORCE_CLOSE_BAR && qty > 0n) {
      boughtLevels.clear();
      return sellAll(state);
    }
    if (k >= NO_NEW_BAR) return [];

    // Whole-position stop-loss vs the average fill price.
    if (qty > 0n) {
      const avg = avgEntryPrice();
      if (avg > 0n && closeRaw * 10000n < avg * BigInt(10000 - STOP_BPS)) {
        boughtLevels.clear();
        return sellAll(state);
      }
    }

    // Per-lot take profit: sell every lot 175 bps above its fill price.
    if (qty > 0n && lots.length > 0) {
      let sellQty = 0n;
      for (const lot of lots) {
        if (closeRaw * 10000n >= lot.price * BigInt(10000 + TARGET_BPS)) sellQty += lot.qty;
      }
      if (sellQty > 0n) {
        if (sellQty >= qty) boughtLevels.clear();
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // Dip ladder: buy one slice per level per episode.
    const posValue = state.value(SYMBOL, qty);
    if (posValue < MAX_POS_USDC && state.cash >= SLICE_USDC) {
      const start = closes.length > ROLL_K ? closes.length - ROLL_K : 0;
      let rollMax = -Infinity;
      for (let i = start; i < closes.length; i++) if (closes[i] > rollMax) rollMax = closes[i];
      const dropBps = ((close - rollMax) / rollMax) * 10000;
      if (dropBps > -RESET_BPS) boughtLevels.clear();
      // Trend filter: 120-bar return and fast-vs-slow EMA.
      let trendOk = true;
      if (closes.length > 120) {
        const r120 = (close / closes[closes.length - 121] - 1) * 10000;
        if (r120 <= -TREND_TOL_BPS) trendOk = false;
      }
      if (emaFast < emaSlow * (1 - TREND_TOL_BPS / 10000)) trendOk = false;
      // Bounce confirmation: only buy on an up close.
      const confirmed = closes.length < 2 || close > closes[closes.length - 2];
      if (trendOk && confirmed) {
        for (let li = 0; li < LEVELS_BPS.length; li++) {
          if (dropBps <= -LEVELS_BPS[li] && !boughtLevels.has(li)) {
            boughtLevels.add(li);
            return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS }];
          }
        }
      }
    }

    return [];
  },
});
