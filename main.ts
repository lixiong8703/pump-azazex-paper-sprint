// Selective rider plus guardrail probes for the pump.fun paper arena.
// Deterministic: no clock, no randomness, bigint price comparisons only.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;
const RIDER_STAKE = (SOL * 15n) / 100n; // 0.15 SOL once per coin
const PROBE_STAKE = (SOL * 12n) / 1000n; // 0.012 SOL, just over the round-trip bar
const MIN_RESERVE = 50n * SOL;
const TAINT_SELL = 3n * SOL;
const WINDOW = 30;
const MAX_POSITIONS = 5;
const MAX_ORDERS = 16;
// Exit bands as percent of filled cost, plus the longest a position may sit.
const BANDS = {
  rider: { takePct: 125n, cutPct: 85n, maxAge: 1500 },
  probe: { takePct: 110n, cutPct: 80n, maxAge: 1800 },
} as const;
// Probe clock: warmup, spacing, filled target, late-run slot release.
const PROBE_CLOCK = { warmup: 2000, spacing: 900, target: 26, releaseAt: 40000 } as const;

interface TapeEvent {
  slot: number;
  user: string;
  isBuy: boolean;
  quote: bigint;
}
interface PriceMark {
  slot: number;
  vq: bigint;
  vt: bigint;
}
interface Coin {
  mint: string;
  creator: string | null;
  createVq: bigint | null;
  createVt: bigint | null;
  tainted: boolean;
  lastTradeSlot: number;
  tape: TapeEvent[];
  prices: PriceMark[];
  riderAttempts: number;
  riderFilled: boolean;
  probed: boolean;
}
interface Held {
  kind: 'rider' | 'probe';
  sinceSlot: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const pendingKind = new Map<string, { kind: 'rider' | 'probe'; mint: string; exit: boolean }>();
let firstSlot: number | null = null;
let riderSeq = 0;
let probeSeq = 0;
let probesFilled = 0;

function coinFor(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: null,
      createVq: null,
      createVt: null,
      tainted: false,
      lastTradeSlot: -1,
      tape: [],
      prices: [],
      riderAttempts: 0,
      riderFilled: false,
      probed: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const c = coinFor(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createVq = BigInt(e.virtual_quote_reserves);
      c.createVt = BigInt(e.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const quote = BigInt(e.quote_amount);
      if (c.creator === null) c.creator = e.creator;
      if (!e.is_buy && (e.user === e.creator || quote >= TAINT_SELL)) c.tainted = true;
      c.lastTradeSlot = e.slot;
      c.tape.push({ slot: e.slot, user: e.user, isBuy: e.is_buy, quote });
      c.prices.push({
        slot: e.slot,
        vq: BigInt(e.virtual_quote_reserves),
        vt: BigInt(e.virtual_token_reserves),
      });
    }
  }
  const cutoff = batch.slot - WINDOW;
  for (const c of coins.values()) {
    while (c.tape.length > 0 && c.tape[0].slot <= cutoff) c.tape.shift();
    while (c.prices.length > 0 && c.prices[0].slot <= cutoff) c.prices.shift();
  }
}

function bookFills(batch: Batch): void {
  for (const f of batch.fills) {
    const tag = pendingKind.get(f.client_id);
    if (tag) {
      pendingKind.delete(f.client_id);
      if (tag.exit) {
        if (f.status === 'filled') held.delete(tag.mint);
      } else if (f.status === 'filled') {
        held.set(tag.mint, { kind: tag.kind, sinceSlot: f.slot });
        if (tag.kind === 'probe') probesFilled += 1;
        if (tag.kind === 'rider') coinFor(tag.mint).riderFilled = true;
      }
    } else if (f.client_id.startsWith('_')) {
      held.delete(f.mint); // harness close: complete / flatten / writeoff
    }
  }
}

// Price a/b >= price c/d  <=>  a*d >= c*b, all bigint.
function priceAtLeast(vq: bigint, vt: bigint, num: bigint, den: bigint, baseVq: bigint, baseVt: bigint): boolean {
  return vq * baseVt * den >= baseVq * vt * num;
}

function flowIsBroad(c: Coin): boolean {
  const buyers = new Set<string>();
  let netInflow = 0n;
  for (const t of c.tape) {
    if (t.isBuy) buyers.add(t.user);
    netInflow += t.isBuy ? t.quote : -t.quote;
  }
  return buyers.size >= 8 && netInflow >= 2n * SOL;
}

function riderQualifies(state: BotState, c: Coin): boolean {
  if (c.tainted || c.riderFilled || c.riderAttempts >= 3) return false;
  if (c.createVq === null || c.createVt === null || c.createVt === 0n) return false;
  const curve = state.curves.get(c.mint);
  if (!curve || curve.complete) return false;
  if (curve.real_quote_reserves < MIN_RESERVE) return false;
  // price >= 1.5x creation price
  if (!priceAtLeast(curve.virtual_quote_reserves, curve.virtual_token_reserves, 3n, 2n, c.createVq, c.createVt)) return false;
  // Broad, current flow inside 30 slots: many buyers, real net inflow.
  if (!flowIsBroad(c)) return false;
  // within 5% of the 30-slot high: current >= 0.95 * high for every mark
  for (const p of c.prices) {
    if (!priceAtLeast(curve.virtual_quote_reserves, curve.virtual_token_reserves, 95n, 100n, p.vq, p.vt)) return false;
  }
  return state.maxBuyLamports(c.mint) >= RIDER_STAKE;
}

// Gross constant-product proceeds of selling all tokens, less ~1.25% curve fee.
function liquidation(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens === 0n) return 0n;
  const gross = (tokens * curve.virtual_quote_reserves) / (curve.virtual_token_reserves + tokens);
  return (gross * 9875n) / 10000n;
}

function shouldExit(state: BotState, mint: string, h: Held): boolean {
  const pos = state.positions.get(mint);
  if (!pos) return false;
  const band = BANDS[h.kind];
  // Taint and the age cap close a position whatever the band says.
  if (coinFor(mint).tainted) return true;
  if (state.slot - h.sinceSlot >= band.maxAge) return true;
  const value = liquidation(state, mint, pos.token_amount) * 100n;
  return value >= pos.cost_lamports * band.takePct || value <= pos.cost_lamports * band.cutPct;
}

function probesDueBy(offset: number): number {
  const { warmup, spacing, target } = PROBE_CLOCK;
  if (offset < warmup) return 0;
  return Math.min(target, Math.floor((offset - warmup) / spacing) + 1);
}

function probeCandidate(state: BotState): Coin | null {
  let best: Coin | null = null;
  let bestReserve = -1n;
  for (const c of coins.values()) {
    if (c.tainted || c.probed || held.has(c.mint)) continue;
    if (state.slot - c.lastTradeSlot > 1500) continue;
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) continue;
    if (state.maxBuyLamports(c.mint) < PROBE_STAKE) continue;
    if (curve.real_quote_reserves > bestReserve) {
      best = c;
      bestReserve = curve.real_quote_reserves;
    }
  }
  return best;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const offset = batch.slot - firstSlot;
    ingest(batch);
    bookFills(batch);
    // Sweep held entries whose position vanished without our sell fill.
    for (const mint of [...held.keys()]) {
      const pendingBuy = [...pendingKind.values()].some((p) => p.mint === mint && !p.exit);
      if (!state.positions.has(mint) && !pendingBuy) held.delete(mint);
    }

    const orders: OrderInput[] = [];
    let cash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Exits first: taint and age override the profit band.
    for (const [mint, h] of held) {
      if (orders.length >= MAX_ORDERS) break;
      const pos = state.positions.get(mint);
      if (!pos || !shouldExit(state, mint, h)) continue;
      if ([...pendingKind.values()].some((p) => p.mint === mint && p.exit)) continue;
      const id = `${h.kind}-${h.kind === 'rider' ? ++riderSeq : ++probeSeq}-x`;
      pendingKind.set(id, { kind: h.kind, mint, exit: true });
      orders.push({ side: 'sell', client_id: id, mint, token_amount: pos.token_amount, max_slippage_bps: 2000 });
      cash -= txFee;
    }

    let committed = state.committedPositionCount();

    // Rider entries, strongest reserve first for determinism under contention.
    const candidates = [...coins.values()]
      .filter((c) => !held.has(c.mint) && riderQualifies(state, c))
      .sort((a, b) => {
        const ra = state.curves.get(a.mint)?.real_quote_reserves ?? 0n;
        const rb = state.curves.get(b.mint)?.real_quote_reserves ?? 0n;
        return ra === rb ? (a.mint < b.mint ? -1 : 1) : ra > rb ? -1 : 1;
      });
    for (const c of candidates) {
      if (orders.length >= MAX_ORDERS || committed >= MAX_POSITIONS) break;
      if (cash < RIDER_STAKE + txFee) break;
      if ([...pendingKind.values()].some((p) => p.mint === c.mint && !p.exit)) continue;
      c.riderAttempts += 1;
      const id = `rider-${++riderSeq}`;
      pendingKind.set(id, { kind: 'rider', mint: c.mint, exit: false });
      orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: RIDER_STAKE, max_slippage_bps: 500 });
      cash -= RIDER_STAKE + txFee;
      committed += 1;
    }

    // Guardrail probes on the final's clock; never take the last slot early.
    const pendingProbes = [...pendingKind.values()].filter((p) => p.kind === 'probe' && !p.exit).length;
    const slotCap = offset > PROBE_CLOCK.releaseAt ? MAX_POSITIONS : MAX_POSITIONS - 1;
    if (
      orders.length < MAX_ORDERS &&
      committed < slotCap &&
      probesFilled + pendingProbes < probesDueBy(offset) &&
      cash >= PROBE_STAKE + txFee
    ) {
      const c = probeCandidate(state);
      if (c) {
        c.probed = true;
        const id = `probe-${++probeSeq}`;
        pendingKind.set(id, { kind: 'probe', mint: c.mint, exit: false });
        orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: PROBE_STAKE, max_slippage_bps: 500 });
      }
    }

    return orders;
  },
});
