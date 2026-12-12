// Pump.fun paper sprint bot: selective rider + guardrail probes.
//
// Two jobs share one 10 SOL paper portfolio and five position slots.
//
// The rider is the only part expected to make money. It waits for a curve that
// has already proved itself -- at least 50 SOL of real reserve, price at least
// 1.5x its creation price, broad fresh buying (8+ distinct buyers and 2+ SOL
// net inflow inside 30 slots) and price still within 5% of the 30-slot high --
// then stakes 0.15 SOL once per coin. It banks +25%, cuts at -15% (both
// measured as liquidation value against the actual filled cost, fees in),
// leaves immediately when the coin is tainted, and never holds past 1500
// slots. A coin is tainted forever when its creator sells or any single sell
// is 3 SOL or larger: informed or whale exit is the clearest rug warning the
// tape gives, so it both forces an exit and bars re-entry.
//
// Probes exist only to clear the guardrail (20 coins with a >=0.01 SOL round
// trip). The schedule is derived from the final's clock, not the dev window:
// the final runs 6 hours, roughly 54000 slots. After a 2000-slot warmup one
// probe falls due every 900 slots until 26 have filled, so the last one is
// due at offset 24500, inside the first half of the final, with six spare
// coins over the bar. Counting happens on fills, so a rejected or failed
// probe does not burn the schedule; the next batch simply probes again.
// Each probe stakes 0.012 SOL on a recently traded, untainted coin and exits
// at +10%, -20% or 1800 slots. Probes never take the last position slot
// (that stays free for a rider) unless the run is past offset 40000 and the
// guardrail is still short.
//
// Everything is deterministic: no clock, no randomness, no environment reads.
// Price comparisons are bigint cross-multiplications, never floats. Orders
// are tagged rider-<n> / probe-<n> so fills are booked by the kind that was
// actually sent, not inferred from the coin's history.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// Rider parameters.
const RIDER_STAKE = 150_000_000n; // 0.15 SOL
const RIDER_MIN_RESERVE = 50n * SOL; // real SOL reserve a curve must already hold
const RIDER_TP_NUM = 125n; // take profit at 125% of filled cost
const RIDER_SL_NUM = 85n; // stop loss at 85% of filled cost
const RIDER_MAX_HOLD_SLOTS = 1500;
const RIDER_MAX_ATTEMPTS = 3;
const WINDOW_SLOTS = 30;
const WINDOW_MIN_BUYERS = 8;
const WINDOW_MIN_NET_INFLOW = 2n * SOL;

// Probe parameters.
const PROBE_STAKE = 12_000_000n; // 0.012 SOL, just over the 0.01 round-trip bar
const PROBE_TARGET_FILLED = 26;
const PROBE_WARMUP_SLOTS = 2000;
const PROBE_PACE_SLOTS = 900;
const PROBE_TP_NUM = 110n;
const PROBE_SL_NUM = 80n;
const PROBE_MAX_HOLD_SLOTS = 1800;
const PROBE_MAX_ATTEMPTS = 2;
const PROBE_MAX_IN_FLIGHT = 3;
const PROBE_FRESH_SLOTS = 1500; // candidate must have traded this recently
const PROBE_EMERGENCY_OFFSET = 40_000; // after this, probes may take the last slot

const BIG_SELL_TAINT = 3n * SOL;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10_000;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
}

interface PriceSample {
  slot: number;
  vq: bigint;
  vt: bigint;
}

interface Tape {
  creator: string | null;
  createVq: bigint;
  createVt: bigint;
  tainted: boolean;
  lastTradeSlot: number;
  trades: TapeTrade[];
  prices: PriceSample[];
}

interface Held {
  kind: 'rider' | 'probe';
  sinceSlot: number;
}

const tapes = new Map<string, Tape>();
const held = new Map<string, Held>();
const sentKind = new Map<string, { kind: 'rider' | 'probe'; mint: string }>();
const riderEntered = new Set<string>();
const riderAttempts = new Map<string, number>();
const probeAttempts = new Map<string, number>();
const probeFilledMints = new Set<string>();
let probeFilledCount = 0;
let riderSeq = 0;
let probeSeq = 0;
let firstSlot = -1;

function tapeOf(mint: string): Tape {
  let tape = tapes.get(mint);
  if (tape === undefined) {
    tape = {
      creator: null,
      createVq: 0n,
      createVt: 0n,
      tainted: false,
      lastTradeSlot: -1,
      trades: [],
      prices: [],
    };
    tapes.set(mint, tape);
  }
  return tape;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const tape = tapeOf(e.mint);
      tape.creator = e.creator;
      tape.createVq = BigInt(e.virtual_quote_reserves);
      tape.createVt = BigInt(e.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const tape = tapeOf(e.mint);
      if (tape.creator === null) tape.creator = e.creator;
      const sol = BigInt(e.sol_amount);
      if (!e.is_buy && (e.user === tape.creator || sol >= BIG_SELL_TAINT)) {
        tape.tainted = true;
      }
      tape.lastTradeSlot = e.slot;
      tape.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
      tape.prices.push({
        slot: e.slot,
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
      });
      const cutoff = e.slot - WINDOW_SLOTS;
      while (tape.trades.length > 0 && tape.trades[0].slot <= cutoff) tape.trades.shift();
      while (tape.prices.length > 0 && tape.prices[0].slot <= cutoff) tape.prices.shift();
    }
  }
}

function bookFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.client_id.startsWith('_')) {
      // Harness close (curve completed, flatten, writeoff): position is gone.
      held.delete(fill.mint);
      continue;
    }
    const sent = sentKind.get(fill.client_id);
    if (sent === undefined) continue;
    sentKind.delete(fill.client_id);
    if (fill.side === 'buy' && fill.status === 'filled') {
      held.set(fill.mint, { kind: sent.kind, sinceSlot: batch.slot });
      if (sent.kind === 'rider') riderEntered.add(fill.mint);
      if (sent.kind === 'probe' && !probeFilledMints.has(fill.mint)) {
        probeFilledMints.add(fill.mint);
        probeFilledCount += 1;
      }
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      held.delete(fill.mint);
    }
    // Rejected/failed buys are retried within the attempt caps; rejected or
    // failed sells leave the position held and the exit rule re-fires.
  }
}

/** Gross SOL a full sell would return at the curve's latest reserves. */
function liquidationValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (curve === undefined || tokens === 0n) return 0n;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt <= 0n || vq <= 0n) return 0n;
  return (tokens * vq) / (vt + tokens);
}

function exitOrders(state: BotState, batch: Batch, budget: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const sellPending = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') sellPending.add(p.order.mint);
  }
  for (const [mint, position] of state.positions) {
    if (orders.length >= budget) break;
    if (sellPending.has(mint)) continue;
    const info = held.get(mint);
    if (info === undefined) continue;
    const tape = tapes.get(mint);
    const value = liquidationValue(state, mint, position.token_amount);
    const cost = position.cost_lamports;
    const tpNum = info.kind === 'rider' ? RIDER_TP_NUM : PROBE_TP_NUM;
    const slNum = info.kind === 'rider' ? RIDER_SL_NUM : PROBE_SL_NUM;
    const maxHold = info.kind === 'rider' ? RIDER_MAX_HOLD_SLOTS : PROBE_MAX_HOLD_SLOTS;
    const shouldExit =
      (tape !== undefined && tape.tainted) ||
      batch.slot - info.sinceSlot >= maxHold ||
      (cost > 0n && value * 100n >= cost * tpNum) ||
      (cost > 0n && value * 100n <= cost * slNum);
    if (!shouldExit) continue;
    const id = `${info.kind}-x${info.kind === 'rider' ? ++riderSeq : ++probeSeq}`;
    sentKind.set(id, { kind: info.kind, mint });
    orders.push({
      side: 'sell',
      mint,
      token_amount: position.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
      client_id: id,
    });
  }
  return orders;
}

function riderSignal(state: BotState, mint: string): boolean {
  const curve = state.curves.get(mint);
  const tape = tapes.get(mint);
  if (curve === undefined || tape === undefined || curve.complete || tape.tainted) return false;
  if (curve.real_quote_reserves < RIDER_MIN_RESERVE) return false;
  if (tape.createVq <= 0n || tape.createVt <= 0n) return false;
  // Price at least 1.5x creation: vq/vt >= 3/2 * createVq/createVt.
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vt <= 0n || 2n * vq * tape.createVt < 3n * tape.createVq * vt) return false;
  // Fresh broad buying inside the window.
  const buyers = new Set<string>();
  let netInflow = 0n;
  for (const t of tape.trades) {
    if (t.buy) {
      buyers.add(t.user);
      netInflow += t.sol;
    } else {
      netInflow -= t.sol;
    }
  }
  if (buyers.size < WINDOW_MIN_BUYERS || netInflow < WINDOW_MIN_NET_INFLOW) return false;
  // Price within 5% of the window high.
  let highVq = 0n;
  let highVt = 1n;
  for (const p of tape.prices) {
    if (p.vq * highVt > highVq * p.vt) {
      highVq = p.vq;
      highVt = p.vt;
    }
  }
  if (highVq > 0n && 100n * vq * highVt < 95n * highVq * vt) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    bookFills(batch);
    // Drop stale held entries: position gone with no sell in flight.
    for (const mint of [...held.keys()]) {
      if (state.positions.has(mint)) continue;
      let sellInFlight = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'sell' && p.order.mint === mint) sellInFlight = true;
      }
      if (!sellInFlight) held.delete(mint);
    }

    const caps = state.hello.caps;
    const txFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let committed = state.committedPositionCount();
    const orders: OrderInput[] = exitOrders(state, batch, caps.max_orders_per_batch);

    // Rider entries.
    for (const mint of state.curves.keys()) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (committed >= caps.max_open_positions) break;
      if (held.has(mint) || riderEntered.has(mint)) continue;
      if ((riderAttempts.get(mint) ?? 0) >= RIDER_MAX_ATTEMPTS) continue;
      if (state.maxBuyLamports(mint) < RIDER_STAKE) continue;
      if (freeCash < RIDER_STAKE + txFee) break;
      if (!riderSignal(state, mint)) continue;
      riderAttempts.set(mint, (riderAttempts.get(mint) ?? 0) + 1);
      const id = `rider-${++riderSeq}`;
      sentKind.set(id, { kind: 'rider', mint });
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: RIDER_STAKE,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: id,
      });
      freeCash -= RIDER_STAKE + txFee;
      committed += 1;
    }

    // Guardrail probes, on the final-clock schedule.
    const offset = batch.slot - firstSlot;
    const due =
      offset < PROBE_WARMUP_SLOTS
        ? 0
        : Math.min(PROBE_TARGET_FILLED, Math.floor((offset - PROBE_WARMUP_SLOTS) / PROBE_PACE_SLOTS) + 1);
    let probesInFlight = 0;
    for (const s of sentKind.values()) if (s.kind === 'probe') probesInFlight += 1;
    let probeNeed = due - probeFilledCount - probesInFlight;
    const probeSlotCeiling =
      offset > PROBE_EMERGENCY_OFFSET ? caps.max_open_positions : caps.max_open_positions - 1;
    if (probeNeed > 0) {
      for (const [mint, curve] of state.curves) {
        if (probeNeed <= 0 || orders.length >= caps.max_orders_per_batch) break;
        if (committed >= probeSlotCeiling) break;
        if (probesInFlight >= PROBE_MAX_IN_FLIGHT) break;
        if (curve.complete || held.has(mint) || probeFilledMints.has(mint)) continue;
        if ((probeAttempts.get(mint) ?? 0) >= PROBE_MAX_ATTEMPTS) continue;
        const tape = tapes.get(mint);
        if (tape === undefined || tape.tainted) continue;
        if (batch.slot - tape.lastTradeSlot > PROBE_FRESH_SLOTS) continue;
        if (state.maxBuyLamports(mint) < PROBE_STAKE) continue;
        if (freeCash < PROBE_STAKE + txFee) break;
        let alreadyPending = false;
        for (const p of state.pending.values()) {
          if (p.order.mint === mint) alreadyPending = true;
        }
        if (alreadyPending) continue;
        probeAttempts.set(mint, (probeAttempts.get(mint) ?? 0) + 1);
        const id = `probe-${++probeSeq}`;
        sentKind.set(id, { kind: 'probe', mint });
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: PROBE_STAKE,
          max_slippage_bps: BUY_SLIPPAGE_BPS,
          client_id: id,
        });
        freeCash -= PROBE_STAKE + txFee;
        committed += 1;
        probesInFlight += 1;
        probeNeed -= 1;
      }
    }

    return orders;
  },
});
