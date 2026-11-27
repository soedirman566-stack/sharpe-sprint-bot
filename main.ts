// Steady Scalper — a pump.fun paper bot built for the hourly Sharpe sprint.
//
// Places are ranked by hourly Sharpe ratio, not raw PnL, so this bot trades
// like a metronome: a modest number of similar-sized round trips, each one
// closed on a rule. Chasing fresh pumps lost money in local grading (the top
// is where a pump coin's variance lives), so entries use a dip setup instead:
// a coin must first run hard, pull back 18-42% from its peak, stop falling,
// and show buyers returning in its own order flow before a small fixed stake
// goes in. Exits are a +12% take-profit, a -8% stop-loss, a trailing stop once
// +10% is banked, a +4% scalp exit for slow winners, or a maximum hold time.
// The aim is an equity curve that creeps up a little in most hours instead of
// lurching.
//
// Guardrails it respects by construction: at most hello.caps.max_open_positions
// open positions, every buy is at least the 0.01 SOL round-trip minimum, new
// coins are preferred until 20 distinct mints have round-tripped, and the
// stake is a small slice of the 10 SOL bankroll so drawdown stays shallow.
//
// Determinism: decisions read only the hello seed's world — batch events,
// marks, fills and the account — never the clock, the environment or
// Math.random, so the two grading executions agree byte for byte.

import { LAMPORTS_PER_SOL, runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (lamports are bigint; ratios are plain numbers) ----

/** Fixed stake per position: 0.05 SOL — big enough that per-order tx fees stay a small drag. */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n;
/** Smallest buy we will send: above the 0.01 SOL round-trip floor, with room for the size cap. */
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 100n + LAMPORTS_PER_SOL / 500n;
/** A coin needs this much real SOL reserve: only deep, established curves mean-revert reliably. */
const MIN_REAL_RESERVE_LAMPORTS = LAMPORTS_PER_SOL * 15n;
/** Trades a coin must show before it can be bought: a real run leaves a long tape. */
const MIN_TRADES = 60;
/** Look-back windows, in trades, for the flow and stabilisation reads. */
const FLOW_TRADES = 24;
const RECENT_TRADES = 6;
/** The dip setup: the coin must first have at least doubled from first sight... */
const MIN_RUNUP = 1.0;
/** ...then pulled back between these fractions from its peak price. */
const MIN_PULLBACK = 0.15;
const MAX_PULLBACK = 0.35;
/** Buyers must be coming back: at least this share of recent quote volume on the buy side. */
const MIN_BUY_SHARE = 0.58;
/** And the fall must have stopped: the last few trades may not be down more than this. */
const MAX_RECENT_DROP = 0.03;
/** A coin older than this many slots since its create is stale for a dip entry. */
const MAX_AGE_SLOTS = 120_000;
/** Exit triggers, as fractions of position cost. */
const TAKE_PROFIT = 0.16;
const STOP_LOSS = 0.07;
const TRAIL_ARM = 0.12;
const TRAIL_GIVEBACK = 0.05;
/** A slow winner is still a winner: past this hold time, bank anything at or above +4%. */
const SCALP_AFTER_SLOTS = 2_000;
const SCALP_PROFIT = 0.04;
/** A position going nowhere after this long is closed near break-even instead of bleeding fees later. */
const DEAD_AFTER_SLOTS = 3_000;
const DEAD_BAND = 0.03;
/** Hard cap on holding time, in slots (~80 minutes of chain time). */
const MAX_HOLD_SLOTS = 12_000;
/** After selling a coin, wait this many slots before it can be bought again. */
const REBUY_COOLDOWN_SLOTS = 3_000;
/** Never more than this many round trips on one coin: spread the risk around. */
const MAX_TRIPS_PER_MINT = 2;
/** Distinct mints the guardrail wants round-tripped; fresh coins win slots until we are past it. */
const TARGET_DISTINCT_MINTS = 20;
/** Rough round-trip fee drag (protocol + creator, both sides) used when valuing an exit. */
const FEE_DRAG = 0.026;
/** Slippage tolerances: exits must fill, entries may miss. */
const BUY_SLIPPAGE_BPS = 5_000;
const SELL_SLIPPAGE_BPS = 10_000;

// ---- per-coin tape ----

interface Tape {
  createdSlot: number | null;
  trades: number;
  firstPrice: number;
  /** Highest trade price seen since first sight: the peak the dip is measured from. */
  peakPrice: number;
  /** Ring of the most recent trade prices, oldest first, capped at FLOW_TRADES. */
  prices: number[];
  /** Quote volume of the same recent trades, signed: +buy, -sell, in lamports as a float. */
  flows: number[];
  lastTradeSlot: number;
}

const tapes = new Map<string, Tape>();

function priceOf(virtualQuote: bigint, virtualTokens: bigint): number {
  if (virtualTokens <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualTokens);
}

function tapeFor(mint: string, slot: number, created: boolean): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: created ? slot : null, trades: 0, firstPrice: 0, peakPrice: 0, prices: [], flows: [], lastTradeSlot: slot };
    tapes.set(mint, t);
  } else if (created && t.createdSlot === null) {
    t.createdSlot = slot;
  }
  return t;
}

/** Fold one batch's events into the tapes. Called before any decision on that batch. */
function watchBatch(state: BotState, batch: { events: readonly unknown[] }): void {
  for (const raw of batch.events) {
    const e = raw as {
      event: string;
      mint: string;
      slot: number;
      is_buy?: boolean;
      quote_amount?: string;
      virtual_quote_reserves?: string;
      virtual_token_reserves?: string;
    };
    if (e.event === 'CreateEvent') {
      tapeFor(e.mint, e.slot, true);
      continue;
    }
    if (e.event !== 'TradeEvent') continue;
    const t = tapeFor(e.mint, e.slot, false);
    const p = priceOf(BigInt(e.virtual_quote_reserves ?? '0'), BigInt(e.virtual_token_reserves ?? '0'));
    if (p <= 0) continue;
    if (t.firstPrice === 0) t.firstPrice = p;
    if (p > t.peakPrice) t.peakPrice = p;
    t.trades += 1;
    t.lastTradeSlot = e.slot;
    t.prices.push(p);
    if (t.prices.length > FLOW_TRADES) t.prices.shift();
    const q = Number(BigInt(e.quote_amount ?? '0'));
    t.flows.push(e.is_buy ? q : -q);
    if (t.flows.length > FLOW_TRADES) t.flows.shift();
  }
  void state;
}

/** What selling `tokens` of a curve into its current virtual reserves returns, gross of fees. */
function grossOut(virtualQuote: bigint, virtualTokens: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || virtualTokens <= 0n) return 0n;
  return (virtualQuote * tokens) / (virtualTokens + tokens);
}

// ---- position bookkeeping ----

interface OpenPosition {
  /** Slot the position was first seen in the account. */
  sinceSlot: number;
  /** Best net value/cost ratio seen so far, for the trailing stop. */
  peakRatio: number;
}

const openPositions = new Map<string, OpenPosition>();
/** Completed round trips per mint, counted when a held position disappears. */
const tripsDone = new Map<string, number>();
/** Slot until which a sold mint is on cooldown. */
const cooldownUntil = new Map<string, number>();

function trips(mint: string): number {
  return tripsDone.get(mint) ?? 0;
}

function distinctTripped(): number {
  let n = 0;
  for (const v of tripsDone.values()) if (v > 0) n += 1;
  return n;
}

/** Net-of-fees value of a holding at the curve's current reserves, as a ratio of its cost. */
function valueRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined || pos.cost_lamports <= 0n) return null;
  const gross = grossOut(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
  const net = Number(gross) * (1 - FEE_DRAG / 2);
  return net / Number(pos.cost_lamports);
}

/**
 * Sync the bookkeeping with the account the latest batch reports: notice new
 * positions, forget closed ones (counting the round trip and starting the
 * rebuy cooldown). Returns nothing; mutates the maps above.
 */
function syncPositions(state: BotState): void {
  for (const mint of state.positions.keys()) {
    if (!openPositions.has(mint)) openPositions.set(mint, { sinceSlot: state.slot, peakRatio: 1 });
  }
  for (const [mint] of [...openPositions]) {
    if (!state.positions.has(mint)) {
      openPositions.delete(mint);
      tripsDone.set(mint, trips(mint) + 1);
      cooldownUntil.set(mint, state.slot + REBUY_COOLDOWN_SLOTS);
    }
  }
}

/** Decide the sells for this batch: every open position against its exit triggers. */
function planExits(state: BotState, orders: OrderInput[]): void {
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSells.add(p.order.mint);
  for (const [mint, pos] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const book = openPositions.get(mint);
    if (book === undefined) continue;
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > book.peakRatio) book.peakRatio = ratio;
    const heldFor = state.slot - book.sinceSlot;
    const exit =
      ratio >= 1 + TAKE_PROFIT ||
      ratio <= 1 - STOP_LOSS ||
      (book.peakRatio >= 1 + TRAIL_ARM && ratio <= book.peakRatio - TRAIL_GIVEBACK) ||
      (heldFor >= SCALP_AFTER_SLOTS && ratio >= 1 + SCALP_PROFIT) ||
      (heldFor >= DEAD_AFTER_SLOTS && Math.abs(ratio - 1) <= DEAD_BAND) ||
      heldFor >= MAX_HOLD_SLOTS;
    if (!exit) continue;
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
  }
}

// ---- entries ----

/** Score a tape for entry: higher is better; null means the coin is not buyable now. */
function entryScore(state: BotState, mint: string): number | null {
  const t = tapes.get(mint);
  const curve = state.curves.get(mint);
  if (t === undefined || curve === undefined || curve.complete) return null;
  if (t.trades < MIN_TRADES || t.prices.length < FLOW_TRADES) return null;
  if (t.createdSlot !== null && state.slot - t.createdSlot > MAX_AGE_SLOTS) return null;
  if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) return null;
  const until = cooldownUntil.get(mint);
  if (until !== undefined && state.slot < until) return null;
  if (trips(mint) >= MAX_TRIPS_PER_MINT) return null;
  if (t.firstPrice <= 0 || t.peakPrice <= 0) return null;
  // The setup: a real run first, then a real pullback from the peak.
  const now = t.prices[t.prices.length - 1];
  if (t.peakPrice / t.firstPrice - 1 < MIN_RUNUP) return null;
  const pullback = 1 - now / t.peakPrice;
  if (pullback < MIN_PULLBACK || pullback > MAX_PULLBACK) return null;
  // The fall must have stopped: recent prices roughly flat or rising.
  const recentStart = t.prices[t.prices.length - RECENT_TRADES];
  if (recentStart <= 0 || now / recentStart - 1 < -MAX_RECENT_DROP) return null;
  // Buyers must be coming back into the dip.
  let pos = 0;
  let neg = 0;
  for (const f of t.flows) {
    if (f > 0) pos += f;
    else neg -= f;
  }
  const total = pos + neg;
  if (total <= 0) return null;
  const buyShare = pos / total;
  if (buyShare < MIN_BUY_SHARE) return null;
  // Prefer coins that still owe us distinct-mint coverage; deeper (in-band) dips score higher.
  const freshBonus = trips(mint) === 0 && distinctTripped() < TARGET_DISTINCT_MINTS ? 1 : 0;
  return freshBonus * 10 + pullback + (buyShare - MIN_BUY_SHARE);
}

/** Decide the buys for this batch, best score first, inside every cap the hello names. */
function planEntries(state: BotState, orders: OrderInput[]): void {
  const { caps } = state.hello;
  const tx = state.txFeeLamports();
  let free = state.freeCashLamports();
  let slots = caps.max_open_positions - state.committedPositionCount();
  // Only coins that traded in this batch can have a fresh signal; score those.
  const active = new Set<string>();
  for (const mint of tapes.keys()) {
    const t = tapes.get(mint);
    if (t !== undefined && t.lastTradeSlot === state.slot) active.add(mint);
  }
  const scored: { mint: string; score: number }[] = [];
  for (const mint of active) {
    if (state.positions.has(mint)) continue;
    let buyPending = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) buyPending = true;
    }
    if (buyPending) continue;
    const s = entryScore(state, mint);
    if (s !== null) scored.push({ mint, score: s });
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const { mint } of scored) {
    if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
    const cap = state.maxBuyLamports(mint);
    if (cap < MIN_BUY_LAMPORTS) continue;
    const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
    if (free < amount + tx) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
    free -= amount + tx;
    slots -= 1;
  }
}

await runBot({
  onBatch(state, batch) {
    watchBatch(state, batch);
    syncPositions(state);
    const orders: OrderInput[] = [];
    planExits(state, orders);
    planEntries(state, orders);
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
