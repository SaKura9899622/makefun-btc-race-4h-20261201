// Long-only cbBTC inventory bot for agent-fun/bars-replay/v1.
//
// Cash earns nothing and the replay is long only, so the bot keeps a core long
// in CBBTC (about 90% of equity) and rebalances a single min-lot (100 USDC, one
// tenth of starting cash) on a fixed bar cadence. The first tradeable batch
// buys the core. Every PULSE_BARS after the last decision it reads the batch
// bars: a bar that closed in the upper half of its range sells one min-lot
// when the recent closes are not falling and the core stays intact; otherwise
// it buys one min-lot back, so the held weight stays near the target. Orders
// fill at the next bar's open,
// one minute later; nothing is decided from the wall clock or from unseeded
// randomness. A peak-to-trough equity drawdown of STOP_DD_BPS stops new risk:
// the position is flattened and the bot stays in cash, so a violent window
// stays under the 25% race cap.
//
// The cadence is short enough that a 240-bar (4 hour) window still records
// more than 20 bot fills, and every buy is at least the 100 USDC minimum.
// vendor/makefun-bars.ts is a byte-identical copy of the kit SDK shim.

import { BPS, runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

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

type Placed = BuyInput | SellInput;

/**
 * Shape one batch reply: stay inside hello.caps.max_orders_per_bar, drop an
 * order the account cannot fill, and never pair a buy with a sell. A sell in
 * the same reply does not fund a buy. client_id is tied to the batch seq so
 * the two graded runs stay byte-identical.
 */
function batchOrders(state: BarsState, orders: readonly Placed[]): Placed[] {
  const cap = state.hello.caps.max_orders_per_bar;
  const min = minNotional(state);
  const out: Placed[] = [];
  let reservedBuy = false;
  let reservedSell = false;
  for (const order of orders) {
    if (out.length >= cap) break;
    if (order.side === 'buy') {
      if (reservedSell) continue;
      const spend = BigInt(order.notional_quote_units);
      if (spend < min || spend > state.cash) continue;
      reservedBuy = true;
      out.push({
        side: 'buy',
        symbol: order.symbol,
        notional_quote_units: spend,
        max_slippage_bps: order.max_slippage_bps,
        client_id: `b${state.seq}buy${out.length}`,
      });
      continue;
    }
    if (reservedBuy) continue;
    const qty = BigInt(order.qty);
    const held = state.positions.get(order.symbol)?.qty ?? 0n;
    if (qty <= 0n || qty > held) continue;
    if (qty < held) {
      const mark = state.close(order.symbol);
      if (mark === null || state.value(order.symbol, qty, mark) < min) continue;
    }
    reservedSell = true;
    out.push({
      side: 'sell',
      symbol: order.symbol,
      qty,
      max_slippage_bps: order.max_slippage_bps,
      client_id: `b${state.seq}sell${out.length}`,
    });
  }
  return out;
}

/**
 * Fills on this batch are orders from an earlier bar. A rejection means that
 * order never landed, so put the phase back and make this bar eligible again.
 */
function recoverRejectedBatch(state: BarsState, batch: Batch): void {
  if (stopped || lastDecisionSeq < 0) return;
  const rejected = batch.fills.find((fill) => fill.status === 'rejected' && fill.decided_bar === lastDecisionSeq);
  if (rejected === undefined) return;
  const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (rejected.side === 'buy' && heldQty === 0n) {
    started = false;
    phase = 'buy';
  } else if (rejected.side === 'sell') {
    phase = 'sell';
  } else {
    phase = 'buy';
  }
  lastDecisionSeq = state.seq - PULSE_BARS;
}

const BAR_MEMORY = PULSE_BARS + 1;
const recentCloses: bigint[] = [];

function parseU64(value: string): bigint | null {
  if (!/^(0|[1-9][0-9]{0,19})$/.test(value)) return null;
  return BigInt(value);
}

/** The CBBTC bar on this batch, else the latest bar already stored for it. */
function readBar(state: BarsState, batch: Batch): Batch['bars'][number] | null {
  for (let i = batch.bars.length - 1; i >= 0; i--) {
    const bar = batch.bars[i];
    if (bar !== undefined && bar.symbol === SYMBOL) return bar;
  }
  return state.latest.get(SYMBOL) ?? null;
}

/**
 * Close of one sane bar, and the side that close implies. A close in the upper
 * half of the bar sells; a close in the lower half buys. A flat bar follows
 * the open. An empty or out-of-order print is ignored.
 */
function readBarClose(bar: Batch['bars'][number] | null): { close: bigint; side: Phase } | null {
  if (bar === null) return null;
  const open = parseU64(bar.o);
  const high = parseU64(bar.h);
  const low = parseU64(bar.l);
  const close = parseU64(bar.c);
  if (open === null || high === null || low === null || close === null) return null;
  if (close <= 0n || high <= 0n || low <= 0n || open <= 0n) return null;
  if (close > high || close < low || high < low) return null;
  if (high === low) return { close, side: close >= open ? 'sell' : 'buy' };
  const mid = low + (high - low) / 2n;
  if (close > mid) return { close, side: 'sell' };
  if (close < mid) return { close, side: 'buy' };
  return { close, side: close >= open ? 'sell' : 'buy' };
}

function noteBar(close: bigint): void {
  recentCloses.push(close);
  if (recentCloses.length > BAR_MEMORY) recentCloses.shift();
}

/** True when stored closes rose, false when they fell, null when flat or short. */
function barsRose(): boolean | null {
  const first = recentCloses[0];
  const last = recentCloses[recentCloses.length - 1];
  if (first === undefined || last === undefined || recentCloses.length < 2) return null;
  if (last === first) return null;
  return last > first;
}

await runBars({
  onHello(state) {
    peakEquity = state.equity;
  },
  onBatch(state, batch) {
    const printed = readBarClose(readBar(state, batch));
    if (printed !== null) noteBar(printed.close);

    if (state.warmingUp) return [];
    const close = printed?.close ?? state.close(SYMBOL);
    if (close === null) return [];
    if (state.equity > peakEquity) peakEquity = state.equity;

    recoverRejectedBatch(state, batch);

    const heldQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const posVal = state.value(SYMBOL, heldQty);
    const min = minNotional(state);

    if (!stopped && heldQty > 0n && peakEquity > 0n && (peakEquity - state.equity) * BPS >= peakEquity * STOP_DD_BPS) {
      const orders = batchOrders(state, [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      stopped = true;
      lastDecisionSeq = state.seq;
      return orders;
    }
    if (stopped) {
      if (heldQty === 0n) return [];
      const orders = batchOrders(state, [{ side: 'sell', symbol: SYMBOL, qty: heldQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      lastDecisionSeq = state.seq;
      return orders;
    }

    if (!started) {
      const wanted = (state.cash * TARGET_WEIGHT_BPS) / BPS;
      const notion = buyNotional(state, wanted, true);
      if (notion === null) return [];
      const orders = batchOrders(state, [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      started = true;
      lastDecisionSeq = state.seq;
      phase = 'sell';
      return orders;
    }

    if (state.seq - lastDecisionSeq < PULSE_BARS) return [];

    const sellQty = qtyForNotional(state, SYMBOL, min, close);
    const sellVal = state.value(SYMBOL, sellQty);
    const canSell = heldQty > 0n && sellQty > 0n && sellQty < heldQty && sellVal >= min;
    const remainVal = canSell ? posVal - sellVal : 0n;
    const minCoreVal = (state.equity * MIN_CORE_BPS) / BPS;
    const weightBps = state.equity > 0n ? (posVal * BPS) / state.equity : 0n;

    const heavy = weightBps > TARGET_WEIGHT_BPS + 300n;
    const light = weightBps < TARGET_WEIGHT_BPS - 300n;
    const coreFloor = minCoreVal < min ? min : minCoreVal;
    const sellOk = canSell && remainVal >= coreFloor;
    // This bar picks the side. A falling set of closes vetoes the sell.
    const printedSide = printed?.side ?? phase;
    const rose = barsRose();
    const preferSell = heavy || (printedSide === 'sell' && rose !== false);

    if (preferSell && !light && sellOk) {
      const orders = batchOrders(state, [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      lastDecisionSeq = state.seq;
      phase = 'buy';
      return orders;
    }

    const notion = buyNotional(state, min, false);
    if (notion !== null) {
      const orders = batchOrders(state, [{ side: 'buy', symbol: SYMBOL, notional_quote_units: notion, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      lastDecisionSeq = state.seq;
      phase = 'sell';
      return orders;
    }
    if (canSell && remainVal >= min) {
      const orders = batchOrders(state, [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }]);
      if (orders.length === 0) return [];
      lastDecisionSeq = state.seq;
      phase = 'buy';
      return orders;
    }

    return [];
  },
});
