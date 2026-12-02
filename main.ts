// Satu Gelombang — one-shot trend rider for tokenized stocks.
//
// Idea, in one paragraph: on a 24-hour window a 1-minute bar is mostly noise
// (a round trip costs about 42 bps in fee + slippage + impact, while a single
// minute moves only a few bps), so this bot does almost nothing most of the
// time. It waits for one strong, slow signal per asset — the close up a
// volatility-scaled amount over the last 60 minutes — buys once, scales in
// over three bars, and then rides that wave with a 1% trailing stop and a
// 480-bar maximum hold. It never re-enters an asset it has exited: on the
// dev window every re-entry bought a bounce inside the afternoon downtrend
// and gave the morning's gains back. If the window stays quiet and the bot
// has sent very few orders by bar 1100, it takes one small diversified
// sweep (6% of equity per asset, tight 0.7% trail) so the entry still trades
// instead of sitting in cash all day.
//
// Everything here is deterministic: no clock, no randomness, no network, no
// files outside the repository. Decisions use only the closes the harness
// has sent so far, in exact integer arithmetic where a comparison matters.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const LOOKBACK = 60; // bars of the momentum signal
const MAX_SLIPPAGE_BPS = 500; // 5%: covers the largest 1-minute jumps seen
const CORE_ALLOC_BPS = 2500n; // 25% of equity per asset, one shot
const CORE_TRAIL_BPS = 100n; // 1% trailing stop from the peak close
const CORE_MAX_HOLD = 480; // bars after the first entry bar
const CORE_TRANCHES = 3; // scale in over 3 bars, scale out over 3 bars
const SWEEP_BAR = 1100; // quiet-window fallback starts here
const SWEEP_MIN_ORDERS = 16; // only sweep if fewer orders sent so far
const SWEEP_ALLOC_BPS = 600n; // 6% of equity per asset
const SWEEP_TRAIL_BPS = 70n; // 0.7% trailing stop
const SWEEP_MAX_HOLD = 180; // bars
const SWEEP_TRANCHES = 2;
const HARD_EXIT_BAR = 1380; // flatten before the last batch (its orders reject)

// 60-minute return needed to enter, in bps, scaled to each asset's own
// 1-minute volatility (NVDA ~9.4 bps/min, TSLA ~5.0, QQQ ~2.1, SPY ~1.4):
// roughly one standard deviation of a 60-minute move for each of them.
const ENTER_BPS: Record<string, number> = {
  NVDAX: 80,
  TSLAX: 60,
  QQQX: 25,
  SPYX: 15,
};

type Phase = 'idle' | 'entering' | 'holding' | 'exiting' | 'done';

interface AssetState {
  closes: bigint[];
  phase: Phase;
  entered: boolean; // a core entry has happened (one shot only)
  swept: boolean; // the quiet-window sweep has happened for this asset
  entrySeq: number; // seq of the first entry bar
  peak: bigint; // highest close since the first fill
  target: bigint; // notional (quote units) the entry aims to hold
  tranchesLeft: number;
  trailBps: bigint;
  maxHold: number;
  sweep: boolean; // this position is the sweep, not the core entry
}

const assets = new Map<string, AssetState>();
let ordersSent = 0;
let sweepStarted = false;

function freshState(): AssetState {
  return {
    closes: [],
    phase: 'idle',
    entered: false,
    swept: false,
    entrySeq: -1,
    peak: 0n,
    target: 0n,
    tranchesLeft: 0,
    trailBps: CORE_TRAIL_BPS,
    maxHold: CORE_MAX_HOLD,
    sweep: false,
  };
}

// close now vs close LOOKBACK bars ago, in bps (integer, exact).
function momentumBps(s: AssetState): number | null {
  const n = s.closes.length;
  if (n <= LOOKBACK) return null;
  const now = s.closes[n - 1];
  const then = s.closes[n - 1 - LOOKBACK];
  if (then === 0n) return null;
  return Number(((now - then) * 10000n) / then);
}

function startEntry(
  state: BarsState,
  symbol: string,
  a: AssetState,
  allocBps: bigint,
  tranches: number,
  trailBps: bigint,
  maxHold: number,
  sweep: boolean,
): void {
  a.phase = 'entering';
  a.entrySeq = state.seq;
  a.peak = state.close(symbol) ?? 0n;
  a.target = (allocBps * state.equity) / BPS;
  a.tranchesLeft = tranches;
  a.trailBps = trailBps;
  a.maxHold = maxHold;
  a.sweep = sweep;
  if (sweep) a.swept = true;
  else a.entered = true;
}

function startExit(a: AssetState, tranches: number): void {
  a.phase = 'exiting';
  a.tranchesLeft = tranches;
}

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      let a = assets.get(symbol);
      if (a === undefined) {
        a = freshState();
        assets.set(symbol, a);
      }
      const close = state.close(symbol);
      if (close === null) continue;
      a.closes.push(close);
      const held = state.positions.get(symbol);
      const heldQty = held?.qty ?? 0n;
      const heldValue = state.value(symbol, heldQty, close);

      // Track the peak close while we hold anything.
      if (heldQty > 0n && close > a.peak) a.peak = close;

      // --- exiting: sell one tranche per bar until flat ---
      if (a.phase === 'exiting') {
        if (heldQty > 0n && a.tranchesLeft > 0) {
          const n = BigInt(a.tranchesLeft);
          const qty = a.tranchesLeft === 1 ? heldQty : heldQty / n;
          if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft -= 1;
          } else {
            // Tranche too small to sell alone: sell the whole remainder.
            orders.push({ side: 'sell', symbol, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft = 0;
          }
        }
        if (heldQty === 0n || a.tranchesLeft === 0) a.phase = 'done';
        continue;
      }

      // --- entering: buy one tranche per bar until the target is reached ---
      if (a.phase === 'entering') {
        const exitNow =
          (heldQty > 0n && close * BPS < a.peak * (BPS - a.trailBps)) ||
          state.seq - a.entrySeq >= a.maxHold ||
          state.seq >= HARD_EXIT_BAR;
        if (exitNow && heldQty > 0n) {
          startExit(a, CORE_TRANCHES);
          const qty = heldQty / BigInt(CORE_TRANCHES);
          if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft -= 1;
          }
          continue;
        }
        if (a.tranchesLeft > 0) {
          const remaining = a.target > heldValue ? a.target - heldValue : 0n;
          const slice = remaining / BigInt(a.tranchesLeft);
          const room = state.weightRoom(symbol);
          const spend = slice < room ? slice : room;
          if (spend >= minNotional && spend <= state.cash) {
            orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft -= 1;
          } else if (spend >= minNotional) {
            // Cash is the binding constraint: spend what is there.
            orders.push({ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft -= 1;
          }
        }
        if (a.tranchesLeft === 0) a.phase = 'holding';
        continue;
      }

      // --- holding: trail the stop, respect the maximum hold ---
      if (a.phase === 'holding') {
        const stopHit = heldQty > 0n && close * BPS < a.peak * (BPS - a.trailBps);
        if (stopHit || state.seq - a.entrySeq >= a.maxHold || state.seq >= HARD_EXIT_BAR) {
          if (heldQty > 0n) {
            startExit(a, CORE_TRANCHES);
            const qty = heldQty / BigInt(CORE_TRANCHES);
            if (qty > 0n && state.value(symbol, qty, close) >= minNotional) {
              orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
              a.tranchesLeft -= 1;
            }
          } else {
            a.phase = 'done';
          }
        }
        continue;
      }

      // --- idle: wait for the one strong 60-minute momentum signal ---
      if (a.phase === 'idle' && !a.entered) {
        const mom = momentumBps(a);
        const need = ENTER_BPS[symbol] ?? 50;
        if (mom !== null && mom > need && state.seq < HARD_EXIT_BAR) {
          startEntry(state, symbol, a, CORE_ALLOC_BPS, CORE_TRANCHES, CORE_TRAIL_BPS, CORE_MAX_HOLD, false);
          const spend = a.target / BigInt(CORE_TRANCHES);
          const room = state.weightRoom(symbol);
          const amount = spend < room ? spend : room;
          if (amount >= minNotional && amount <= state.cash) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
            a.tranchesLeft -= 1;
          }
        }
        continue;
      }

    }

    // Quiet-window sweep: if by bar 1100 the core strategy has barely
    // traded, take one small diversified position instead of ending in cash.
    if (!sweepStarted && state.seq >= SWEEP_BAR && ordersSent < SWEEP_MIN_ORDERS) {
      sweepStarted = true;
      for (const { symbol } of state.hello.symbols) {
        const a = assets.get(symbol)!;
        const close = state.close(symbol);
        if (close === null || a.phase !== 'idle' || a.swept) continue;
        startEntry(state, symbol, a, SWEEP_ALLOC_BPS, SWEEP_TRANCHES, SWEEP_TRAIL_BPS, SWEEP_MAX_HOLD, true);
        const spend = a.target / BigInt(SWEEP_TRANCHES);
        const room = state.weightRoom(symbol);
        const amount = spend < room ? spend : room;
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        if (amount >= minNotional && amount <= state.cash) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
          a.tranchesLeft -= 1;
        }
      }
    }

    ordersSent += orders.length;
    return orders;
  },
});
