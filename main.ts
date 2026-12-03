// Sticky cross-sectional momentum rotation on tokenized stocks (NVDAX, QQQX, SPYX, TSLAX).
//
// Idea: on 1-minute bars the round trip costs ~42 bps (10 fee + 5 slippage + impact),
// so the only rotations worth paying for are decisive ones. The bot therefore checks
// every 48 bars whether the top 3 assets by trailing 90-bar return have changed, and
// rotates only then; a holding that slips out of the top 3 is kept when its return is
// still within 60 bps of the weakest wanted asset (stickiness kills whipsaw), and an
// asset is only bought while its trailing 90-bar return is non-negative, so in a
// broad decline the bot sits in cash instead of catching falling knives.
//
// Every entry and exit is staged in 2 equal tranches on consecutive bars: smaller
// fills pay less price impact, and the staged orders are also what keeps the bot
// trading steadily through the window instead of bunching into a few big moves.
//
//   - Rank: trailing 90-bar return, exact cross-multiplied comparison; ties keep
//     universe order (Array.sort is stable).
//   - Rebalance bars: first at max(90, warm-up), then every 48 bars.
//   - Buys: cash split evenly over the incoming symbols, each capped at 50% of
//     equity; never below the minimum notional. A sell's proceeds never fund a buy
//     of the same reply: buys start the bar after the last sell tranche fills.
//   - Slippage left wide open (10_000 bps); a 1-minute move never gets near it.
//   - Deterministic: no clock, no environment, no randomness; only bar closes.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK_BARS = 90;
const REBALANCE_EVERY = 48;
const TOP_N = 3;
const STICKY_BPS = 60;
const TRANCHES = 2;
const MAX_SLIPPAGE_BPS = 10_000;

/** Each universe symbol's latest close as of every batch so far (null before its first bar). */
const history = new Map<string, (bigint | null)[]>();
/** The next rebalance bar; set from hello: max(LOOKBACK_BARS, the warm-up's batches). */
let nextRebalance = LOOKBACK_BARS;

/** A staged exit still in flight: how much is left to sell, in how many parts. */
let sellParts: { symbol: string; qtyLeft: bigint; partsLeft: number }[] | null = null;
/** The symbols to buy once the current rotation's sells have filled. */
let entering: string[] | null = null;
/** A staged entry in flight: how much notional is left to spend, in how many parts. */
let buyParts: { symbol: string; notionalLeft: bigint; partsLeft: number }[] | null = null;

/** How many symbols the bot holds at most. */
const slots = (state: BarsState) =>
  Math.min(TOP_N, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);

/** Trailing return of a symbol in bps as a float (prices fit exactly in a double). */
function trailingBps(now: bigint, then: bigint): number {
  return (Number(now - then) / Number(then)) * 10_000;
}

/** The target symbols as of batch `seq`: top TOP_N by trailing return, bought only
 *  while the return is non-negative, with sticky holdings kept on near-ties. */
function target(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; score: number; up: boolean }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const closes = history.get(symbol)!;
    const now = closes[seq];
    const then = closes[seq - LOOKBACK_BARS];
    if (now === null || now === undefined || then === null || then === undefined) continue;
    ranked.push({ symbol, score: trailingBps(now, then), up: now >= then });
  }
  ranked.sort((a, b) => b.score - a.score); // stable: ties keep universe order
  let want = ranked.slice(0, slots(state)).filter((x) => x.up).map((x) => x.symbol);
  if (want.length > 0) {
    const scoreOf = new Map(ranked.map((x) => [x.symbol, x.score] as const));
    const worstWant = Math.min(...want.map((s) => scoreOf.get(s)!));
    const held = [...state.positions.keys()];
    const keep = held.filter((s) => !want.includes(s) && (scoreOf.get(s) ?? -Infinity) >= worstWant - STICKY_BPS);
    if (keep.length > 0) {
      const drop = want.filter((s) => !held.includes(s)).sort((a, b) => scoreOf.get(a)! - scoreOf.get(b)!);
      for (let i = 0; i < keep.length && i < drop.length; i++) {
        want.splice(want.indexOf(drop[i]), 1);
        want.push(keep[i]);
      }
      want.sort((a, b) => scoreOf.get(b)! - scoreOf.get(a)!);
    }
  }
  return want;
}

/** The next part of every staged sell (first part included): half the remainder,
 *  the last part taking whatever is left. */
function sellPartOrders(): OrderInput[] {
  const out: OrderInput[] = [];
  const rest: typeof sellParts = [];
  for (const part of sellParts!) {
    const qty = part.partsLeft === 1 ? part.qtyLeft : part.qtyLeft / BigInt(TRANCHES);
    if (qty > 0n) out.push({ side: 'sell', symbol: part.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    const left = part.qtyLeft - qty;
    if (part.partsLeft > 1 && left > 0n) rest.push({ symbol: part.symbol, qtyLeft: left, partsLeft: part.partsLeft - 1 });
  }
  sellParts = rest.length > 0 ? rest : null;
  return out;
}

/** Build the staged buy plan for the incoming symbols from current cash/equity. */
function startBuys(state: BarsState, symbols: readonly string[]): OrderInput[] {
  const { caps, fees } = state.hello;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null);
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice < BigInt(fees.min_notional_quote_units)) return [];
  buyParts = coming.map((symbol) => ({ symbol, notionalLeft: slice, partsLeft: TRANCHES }));
  return buyPartOrders(state);
}

/** The next part of every staged buy. */
function buyPartOrders(state: BarsState): OrderInput[] {
  const { fees } = state.hello;
  const out: OrderInput[] = [];
  const rest: typeof buyParts = [];
  for (const part of buyParts!) {
    const amount = part.partsLeft === 1 ? part.notionalLeft : part.notionalLeft / BigInt(TRANCHES);
    if (amount >= BigInt(fees.min_notional_quote_units)) {
      out.push({ side: 'buy', symbol: part.symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    const left = part.notionalLeft - amount;
    if (part.partsLeft > 1 && left >= BigInt(fees.min_notional_quote_units)) {
      rest.push({ symbol: part.symbol, notionalLeft: left, partsLeft: part.partsLeft - 1 });
    }
  }
  buyParts = rest.length > 0 ? rest : null;
  return out;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK_BARS, state.warmupBars);
  },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      closes.push(state.close(symbol));
      history.set(symbol, closes);
    }
    // Finish a staged exit first: its proceeds fund the buys that follow.
    if (sellParts !== null) return sellPartOrders();
    // Then finish a staged entry.
    if (buyParts !== null) return buyPartOrders(state);
    if (entering !== null) {
      const want = entering;
      entering = null;
      return startBuys(state, want);
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE_EVERY;
    const want = target(state, batch.seq);
    const sells = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ symbol, qtyLeft: p.qty, partsLeft: TRANCHES }));
    if (sells.length === 0) return startBuys(state, want);
    sellParts = sells;
    entering = want;
    return sellPartOrders();
  },
});
