// Long-only cbBTC inventory bot for agent-fun/bars-replay/v1.
//
// Cash earns nothing and the replay is long only, so the bot keeps a core long
// in CBBTC (about 90% of equity) and rebalances a single min-lot (100 USDC, one
// tenth of starting cash) on a fixed bar cadence. The first tradeable batch
// buys the core. Every PULSE_BARS after the last decision it either sells one
// min-lot, if that would leave the core intact, or buys one min-lot back, so
// the held weight stays near the target. Orders fill at the next bar's open,
// one minute later; nothing is decided from the wall clock or from unseeded
// randomness. A peak-to-trough equity drawdown of STOP_DD_BPS stops new risk:
// the position is flattened and the bot stays in cash, so a violent window
// stays under the 25% race cap.
//
// The cadence is short enough that a 240-bar (4 hour) window still records
// more than 20 bot fills, and every buy is at least the 100 USDC minimum.
// vendor/makefun-bars.ts is a byte-identical copy of the kit SDK shim.

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TARGET_WEIGHT_BPS = 9_000n; // 90% of equity
const MIN_CORE_BPS = 6_500n; // do not pulse-sell through this floor
const PULSE_BARS = 11;
const STOP_DD_BPS = 1_800n; // 18%
const MAX_SLIPPAGE_BPS = 100;

type Phase = 'buy' | 'sell';

let lastDecisionSeq = -10_000;
let phase: Phase = 'buy';
let started = false;
let stopped = false;
let peakEquity = 0n;

function minNotional(state: BarsState): bigint {
  return BigInt(state.hello.fees.min_notional_quote_units);
}

function scales(state: BarsState, symbol: string): { qty_scale: number; price_scale: number; quote_scale: number } {
  const s = state.symbols.get(symbol);
  if (s === undefined) throw new Error(`unknown symbol ${symbol}`);
  return { qty_scale: s.qty_scale, price_scale: s.price_scale, quote_scale: state.hello.capital.quote_scale };
}

/** Smallest qty whose mark at `price` is at least `notional` quote units. */
function qtyForNotional(state: BarsState, symbol: string, notional: bigint, price: bigint): bigint {
  if (price <= 0n || notional <= 0n) return 0n;
  const sc = scales(state, symbol);
  const num = notional * 10n ** BigInt(sc.qty_scale + sc.price_scale);
  const den = price * 10n ** BigInt(sc.quote_scale);
  return (num + den - 1n) / den;
}

function buyNotional(state: BarsState, wanted: bigint, spendRemainder: boolean): bigint | null {
  const min = minNotional(state);
  if (state.cash < min) return null;
  let notion = wanted;
  if (notion < min) notion = min;
  if (notion > state.cash) notion = state.cash;
  // Only the opening core may absorb a leftover that is too small to trade later.
  // Pulse buys stay at one min lot so a leftover cash buffer is not spent in full.
  if (spendRemainder && state.cash - notion > 0n && state.cash - notion < min) notion = state.cash;
  const close = state.close(SYMBOL);
  if (close === null) return null;
  const held = state.value(SYMBOL, state.positions.get(SYMBOL)?.qty ?? 0n);
  const room = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS - held;
  if (room < min) return null;
  if (notion > room) {
    notion = room;
    if (notion < min) return null;
  }
  return notion;
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },
  onBatch(state) {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const posVal = state.value(SYMBOL, heldQty);
    const min = minNotional(state);

    if (!stopped && heldQty > 0n && peakEquity > 0n && (peakEquity - state.equity) * BPS >= peakEquity * STOP_DD_BPS) {
      stopped = true;
      lastDecisionSeq = state.seq;
      return [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }
    if (stopped) return [];

    if (!started) {
      const wanted = (state.cash * TARGET_WEIGHT_BPS) / BPS;
      const notion = buyNotional(state, wanted, true);
      if (notion === null) return [];
      started = true;
      lastDecisionSeq = state.seq;
      phase = 'sell';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }

    if (state.seq - lastDecisionSeq < PULSE_BARS) return [];

    const sellQty = qtyForNotional(state, SYMBOL, min, close);
    const sellVal = state.value(SYMBOL, sellQty);
    const canSell = heldQty > 0n && sellQty > 0n && sellQty < heldQty && sellVal >= min;
    const remainVal = canSell ? posVal - sellVal : 0n;
    const minCoreVal = (state.equity * MIN_CORE_BPS) / BPS;
    const weightBps = state.equity > 0n ? (posVal * BPS) / state.equity : 0n;

    const wantSell = phase === 'sell' || weightBps > TARGET_WEIGHT_BPS + 300n;
    const wantBuy = phase === 'buy' || weightBps < TARGET_WEIGHT_BPS - 300n;

    if (wantSell && canSell && remainVal >= (minCoreVal < min ? min : minCoreVal)) {
      lastDecisionSeq = state.seq;
      phase = 'buy';
      return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
    }

    if (wantBuy) {
      const notion = buyNotional(state, min, false);
      if (notion === null) {
        if (canSell && remainVal >= min) {
          lastDecisionSeq = state.seq;
          phase = 'buy';
          return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies SellInput];
        }
        return [];
      }
      lastDecisionSeq = state.seq;
      phase = 'sell';
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS } satisfies BuyInput];
    }

    return [];
  },
});
