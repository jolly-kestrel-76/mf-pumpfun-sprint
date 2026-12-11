// mf-pumpfun-sprint: a selective, small-size pump.fun bonding-curve bot.
//
// Design premise (fees decide everything): curve fees are ~1.25% per side plus
// 0.000105 SOL of tx fees per order, and the size cap is 1% of a curve's real
// SOL reserve. Most pump.fun coins go to zero and most flow is noise, so this
// bot trades rarely and small: it only buys mature, liquid curves showing
// sustained, broad-based buy pressure that has not already gone vertical, and
// it exits on take-profit / trailing stop / stop-loss / time stop. Position
// size is capped well under the 10 SOL bankroll so a bad window costs a
// fraction of a SOL, not several SOL.
//
// Qualification guardrail (>=20 distinct coins with a >=0.01 SOL round trip,
// max drawdown <=50%) is handled explicitly: selective trades count toward
// it, and if the counted pace lags the assumed 6h window the bot tops up with
// minimal 0.015 SOL probe round trips on the most liquid curves available
// (buy, then sell as soon as the position lands). Probes are paced from the
// start of the window so qualification is banked early, not chased late.
//
// Deterministic: no clock, no environment, no Math.random. Elapsed time comes
// from event block_time/timestamp in the batch stream; iteration is over
// insertion-ordered maps fed by that stream.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ params
// Final parameters, selected after local grading of several variants
// (momentum / reversion / sniper entries, sizes 0.05-0.35 SOL, exit grids);
// see STRATEGY.md for the scores. The shipped signal is mature-curve
// momentum with fast exits: tight stop, short time stop, moderate target.
interface Params {
  sizeSol: number; // target buy size for a selective entry
  minRealSol: number;
  maxRealSol: number;
  minAgeSlots: number;
  windowSlots: number; // flow lookback
  minNetSol: number; // net buy flow in window
  minBuys: number;
  minBuyers: number;
  minPriceUp: number; // price change over window, fraction
  maxPriceUp: number;
  maxBuyerShare: number;
  takeProfit: number;
  stopLoss: number;
  trailArm: number;
  trail: number;
  maxHoldSlots: number;
  buySlipBps: number;
  maxEntries: number; // selective entries over the whole run
}

const P: Params = {
  sizeSol: 0.2, minRealSol: 6, maxRealSol: 65, minAgeSlots: 150,
  windowSlots: 120, minNetSol: 1.2, minBuys: 5, minBuyers: 4,
  minPriceUp: 0.03, maxPriceUp: 0.6, maxBuyerShare: 0.55,
  takeProfit: 0.25, stopLoss: 0.10,
  trailArm: 0.14, trail: 0.12, maxHoldSlots: 500, buySlipBps: 600, maxEntries: 60,
};

const SOL = 1_000_000_000;
const PROBE_SOL = 0.015; // > 0.01 guardrail minimum, with fee headroom
const PROBE_TARGET = 22; // counted distinct round-trip mints to bank
// Probe venue quality bar: real reserve >= 8 SOL keeps the 0.015 SOL probe far
// under the 1%-of-reserve cap and the curve deep enough that the round trip
// costs little more than fees; activity within 50 slots means the sell side
// will actually fill promptly. Calmness is scored over a 60-slot window,
// half the entry window, so a probe avoids buying into a fresh spike.
const PROBE_MIN_REAL_SOL = 8;
const PROBE_RECENT_SLOTS = 50;
const PROBE_FLOW_SLOTS = 60;
const WINDOW_SECS = 6 * 3600; // final window length; pacing assumption
const ENTRY_CUTOFF_SECS = WINDOW_SECS - 20 * 60; // no new selective entries late
const MAX_CONCURRENT = 4; // leave one position slot free for probes/exits
// Long-high lookback for the dip measure: ~2500 slots (~17 min) of tape, well
// beyond the 120-slot entry window, so dipFromHigh reflects the coin's recent
// range rather than just the current push. Tape is pruned at 3000 slots, so
// this stays inside what is retained.
const LONG_HIGH_SLOTS = 2500;
// Entry requires the last price within 10% of the window high: the push is
// still live, not already fading (a fade after a spike is the usual rug shape).
const NEAR_HIGH_MIN = 0.9;

interface TapeTrade { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Coin {
  mint: Pubkey;
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  tape: TapeTrade[];
  lastPrice: number;
  lastTradeSlot: number;
  realSol: number;
  entries: number;
  cooldownUntil: number;
}
interface Held {
  entrySlot: number;
  peakRatio: number;
  probe: boolean;
  countedBuy: boolean; // filled buy was >= 0.01 SOL
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probePending = new Set<Pubkey>(); // probe buy sent, not yet landed/sold
const counted = new Set<Pubkey>(); // distinct mints with a completed >=0.01 round trip
const boughtBig = new Set<Pubkey>(); // mints with a filled buy >= 0.01 (round trip open)
let firstTime = 0; // first event block_time seen (seconds)
let nowTime = 0;
let selectiveEntries = 0;
let lastProbeTime = -1e9;

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint, createdSlot: null, creator: null, creatorSold: false, tape: [],
      lastPrice: 0, lastTradeSlot: -1, realSol: 0, entries: 0, cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n || vq <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Approximate SOL received selling `tokens` into the curve, fees deducted. */
function liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves);
  const vt = Number(curve.virtual_token_reserves);
  const real = Number(curve.real_quote_reserves);
  if (vq <= 0 || vt <= 0) return 0;
  const t = Number(tokens);
  let gross = (vq * t) / (vt + t);
  if (real > 0) gross = Math.min(gross, real * 0.995);
  return (gross * 0.9875) / SOL; // ~1.25% curve fees on the sell side
}

interface Flow {
  net: number; buys: number; buyers: number; buySol: number;
  maxBuyerShare: number; priceUp: number; nearHigh: number; lastBuy: boolean;
  dipFromHigh: number;
}

function flow(c: Coin, slot: number, windowSlots: number): Flow {
  const from = slot - windowSlots;
  let net = 0, buys = 0, buySol = 0, firstPrice = 0, high = 0, lastBuy = false;
  const byBuyer = new Map<string, number>();
  for (const t of c.tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0 && t.price > 0) firstPrice = t.price;
    if (t.price > high) high = t.price;
    lastBuy = t.buy;
    if (t.buy) {
      buys++; buySol += t.sol; net += t.sol;
      byBuyer.set(t.user, (byBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      net -= t.sol;
    }
  }
  let maxShare = 0;
  for (const v of byBuyer.values()) if (buySol > 0) maxShare = Math.max(maxShare, v / buySol);
  // Dip is measured against the longer high (see LONG_HIGH_SLOTS).
  let longHigh = high;
  const longFrom = slot - LONG_HIGH_SLOTS;
  for (const t of c.tape) if (t.slot >= longFrom && t.price > longHigh) longHigh = t.price;
  return {
    net, buys, buyers: byBuyer.size, buySol, maxBuyerShare: maxShare,
    priceUp: firstPrice > 0 && c.lastPrice > 0 ? c.lastPrice / firstPrice - 1 : 0,
    nearHigh: high > 0 ? c.lastPrice / high : 0,
    lastBuy,
    dipFromHigh: longHigh > 0 && c.lastPrice > 0 ? 1 - c.lastPrice / longHigh : 0,
  };
}

function entrySignal(c: Coin, slot: number): boolean {
  if (c.realSol < P.minRealSol || c.realSol > P.maxRealSol) return false;
  if (c.creatorSold) return false;
  if (c.createdSlot !== null) {
    const age = slot - c.createdSlot;
    if (age < P.minAgeSlots) return false;
  }
  const f = flow(c, slot, P.windowSlots);
  if (f.net < P.minNetSol || f.buys < P.minBuys || f.buyers < P.minBuyers) return false;
  if (f.maxBuyerShare > P.maxBuyerShare) return false;
  if (!f.lastBuy) return false;
  if (f.priceUp < P.minPriceUp || f.priceUp > P.maxPriceUp) return false;
  if (f.nearHigh < NEAR_HIGH_MIN) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const caps = state.hello.caps;

    // ---- ingest events into tapes; note time
    const touched: Coin[] = [];
    const touchedSet = new Set<Pubkey>();
    for (const e of batch.events) {
      const bt = e.block_time ?? Number(e.timestamp);
      if (bt > 0) {
        if (firstTime === 0) firstTime = bt;
        if (bt > nowTime) nowTime = bt;
      }
      const c = coin(e.mint);
      if (e.event === 'CreateEvent') {
        c.createdSlot = e.slot;
        c.creator = e.creator;
        c.lastPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      } else if (e.event === 'TradeEvent') {
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (price > 0) c.lastPrice = price;
        c.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        c.lastTradeSlot = e.slot;
        if (c.creator !== null && e.user === c.creator && !e.is_buy) c.creatorSold = true;
        c.tape.push({
          slot: e.slot, buy: e.is_buy,
          sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user, price,
        });
        // Prune tape: keep ~3000 slots, hard cap for very hot coins.
        while (c.tape.length > 0 && c.tape[0].slot < slot - 3000) c.tape.shift();
        if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
      }
      if (!touchedSet.has(e.mint)) { touchedSet.add(e.mint); touched.push(c); }
    }
    const elapsed = firstTime > 0 ? nowTime - firstTime : 0;

    // ---- fills: track counted round trips and probe state
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') probePending.delete(f.mint);
        continue;
      }
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
      if (f.side === 'sell' && boughtBig.has(f.mint)) counted.add(f.mint);
    }

    const pendingBuy = new Set<Pubkey>();
    const pendingSell = new Set<Pubkey>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    }
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    const maxOrders = caps.max_orders_per_batch;

    // ---- exits first (frees position slots and cash)
    for (const [mint, pos] of state.positions) {
      let h = held.get(mint);
      if (!h) {
        h = { entrySlot: slot, peakRatio: 1, probe: probePending.has(mint), countedBuy: boughtBig.has(mint) };
        held.set(mint, h);
      }
      if (pendingSell.has(mint)) continue;
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (curve?.complete) continue; // harness closes it
      const costSol = Number(pos.cost_lamports) / SOL;
      const valueSol = liquidationSol(state, mint, pos.token_amount);
      const ratio = costSol > 0 ? valueSol / costSol : 1;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const heldSlots = slot - h.entrySlot;
      let exit = false;
      if (h.probe) exit = true; // probe round trip: sell as soon as it lands
      else if (ratio >= 1 + P.takeProfit) exit = true;
      else if (ratio <= 1 - P.stopLoss) exit = true;
      else if (h.peakRatio >= 1 + P.trailArm && ratio <= h.peakRatio * (1 - P.trail)) exit = true;
      else if (c?.creatorSold) exit = true;
      else if (heldSlots >= P.maxHoldSlots && ratio < 1.1) exit = true;
      else if (heldSlots >= P.maxHoldSlots * 2) exit = true;
      else if (elapsed >= ENTRY_CUTOFF_SECS && ratio < 1.05) exit = true; // wind down late
      if (exit && orders.length < maxOrders) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        free -= tx;
        if (c) c.cooldownUntil = slot + 400;
      }
    }
    // Forget held records for positions that are gone.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) {
        held.delete(mint);
        probePending.delete(mint);
      }
    }

    const committed = state.committedPositionCount();
    let slotsFree = Math.min(caps.max_open_positions, MAX_CONCURRENT + 1) - committed;

    // ---- probe round trips for the qualification guardrail
    // Pace: bank PROBE_TARGET counted mints by ~4.5h, faster if behind late.
    const inFlight = probePending.size;
    const have = counted.size + inFlight;
    const paceTarget = Math.min(PROBE_TARGET, Math.floor((elapsed / (4.5 * 3600)) * PROBE_TARGET) + 2);
    const probeGap = elapsed > WINDOW_SECS - 1800 ? 15 : 60;
    if (
      have < PROBE_TARGET && have < paceTarget &&
      elapsed - lastProbeTime >= probeGap &&
      slotsFree > 0 && orders.length < maxOrders &&
      free > BigInt(Math.floor((PROBE_SOL + 0.001) * SOL))
    ) {
      // Most liquid recently-active curve we have not counted or held.
      // Prefer a calm, liquid curve: a probe bought into a vertical move
      // tends to give the move back before the sell lands.
      let best: Coin | null = null;
      let bestScore = Infinity;
      for (const c of touched) {
        if (counted.has(c.mint) || boughtBig.has(c.mint)) continue;
        if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
        if (c.realSol < PROBE_MIN_REAL_SOL || slot - c.lastTradeSlot > PROBE_RECENT_SLOTS) continue;
        if (state.maxBuyLamports(c.mint) < BigInt(Math.floor(PROBE_SOL * SOL))) continue;
        const f = flow(c, slot, PROBE_FLOW_SLOTS);
        const score = Math.abs(f.priceUp) + Math.abs(f.net) / Math.max(c.realSol, 1);
        if (score < bestScore) { bestScore = score; best = c; }
      }
      if (best) {
        const amount = BigInt(Math.floor(PROBE_SOL * SOL));
        orders.push({ side: 'buy', mint: best.mint, quote_lamports: amount, max_slippage_bps: 1500 });
        probePending.add(best.mint);
        held.set(best.mint, { entrySlot: slot, peakRatio: 1, probe: true, countedBuy: true });
        lastProbeTime = elapsed;
        free -= amount + tx;
        slotsFree--;
      }
    }

    // ---- selective entries
    if (elapsed < ENTRY_CUTOFF_SECS && selectiveEntries < P.maxEntries) {
      for (const c of touched) {
        if (orders.length >= maxOrders) break;
        if (slotsFree <= 1) break; // keep one slot spare
        if (state.positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
        if (c.entries >= 1 || slot < c.cooldownUntil) continue;
        if (!entrySignal(c, slot)) continue;
        const cap = state.maxBuyLamports(c.mint);
        const target = BigInt(Math.floor(P.sizeSol * SOL));
        const amount = cap < target ? (cap * 95n) / 100n : target;
        if (amount < 20_000_000n) continue; // <0.02 SOL: fixed fees dominate
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: P.buySlipBps });
        held.set(c.mint, { entrySlot: slot, peakRatio: 1, probe: false, countedBuy: amount >= 10_000_000n });
        c.entries++;
        selectiveEntries++;
        free -= amount + tx;
        slotsFree--;
      }
    }

    return orders.slice(0, maxOrders);
  },
});
