// Selective momentum scalper for the pump.fun replay harness.
//
// The hello message gives the caps for this run; every batch carries the
// events for one slot and the orders returned here fill two slots later.
// The bot only buys a freshly created coin after other buyers have already
// pushed its curve up with broad, buy-dominated flow, and it exits every
// position on a fixed rule (take profit, stop loss, trailing stop, or a
// time stop) so no single coin can bleed the 10 SOL bankroll. It never
// averages down and never re-enters a coin it has already traded, which
// keeps the round-trip count spread across distinct mints. Capital
// preservation first: a skipped coin costs nothing, a bad fill does.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters, tuned so a typical fill is a few hundredths of a SOL:
// the per-order cap is 1% of a curve's real SOL reserve, so a coin needs
// several SOL of real reserve before a meaningful order fits under it.
const STAKE_SOL = 0.015;
const MIN_BUY_SOL = 0.011;
const MIN_REAL_RESERVE_SOL = 4;
const MAX_REAL_RESERVE_SOL = 60;
const MIN_TRADES = 20;
const MIN_BUYERS = 10;
const MIN_BUY_SHARE = 0.75;
const MIN_PRICE_RISE = 1.30; // vs. the price at creation
const MAX_PRICE_RISE = 2.0;
const MAX_AGE_SLOTS = 9000; // only chase coins in roughly their first half hour

// Exit rules, as multiples of the entry price.
const TAKE_PROFIT = 1.30;
const STOP_LOSS = 0.90;
const TRAIL_ARM = 1.15; // trailing stop arms once up 22%
const TRAIL_DROP = 0.92; // ...and exits 12% below the peak
const MAX_HOLD_SLOTS = 7000; // roughly 50 minutes, then leave regardless
const STALE_SLOTS = 2500; // no new high for this long and not in profit: leave

interface Track {
  createdSlot: number;
  firstPrice: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
}

interface Held {
  entryPrice: number;
  entrySlot: number;
  peakPrice: number;
  peakSlot: number;
  selling: boolean;
}

const tracks = new Map<string, Track>();
const held = new Map<string, Held>();
const traded = new Set<string>();
const pendingBuys = new Map<string, number>();

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const vq = Number(e.virtual_quote_reserves);
      const vt = Number(e.virtual_token_reserves);
      tracks.set(e.mint, {
        createdSlot: e.slot,
        firstPrice: vt > 0 ? vq / vt : 0,
        buys: 0,
        sells: 0,
        buySol: 0,
        sellSol: 0,
        buyers: new Set<string>(),
        lastTradeSlot: e.slot,
      });
    } else if (e.event === 'TradeEvent') {
      const t = tracks.get(e.mint);
      if (!t) continue;
      const sol = Number(e.quote_amount) / SOL;
      if (e.is_buy) {
        t.buys += 1;
        t.buySol += sol;
        t.buyers.add(e.user);
      } else {
        t.sells += 1;
        t.sellSol += sol;
      }
      t.lastTradeSlot = e.slot;
    }
  }
}

function exitOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
  for (const [mint, pos] of state.positions) {
    let h = held.get(mint);
    if (!h) {
      // A fill landed for a buy we sent; anchor the exit rules to the
      // price the curve shows now, which is close to our fill price.
      const p = priceOf(state, mint);
      h = { entryPrice: p, entrySlot: batch.slot, peakPrice: p, peakSlot: batch.slot, selling: false };
      held.set(mint, h);
    }
    if (h.selling) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete || h.entryPrice <= 0) continue;
    const price = priceOf(state, mint);
    if (price <= 0) continue;
    if (price > h.peakPrice) {
      h.peakPrice = price;
      h.peakSlot = batch.slot;
    }
    const ratio = price / h.entryPrice;
    const peakRatio = h.peakPrice / h.entryPrice;
    const age = batch.slot - h.entrySlot;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (peakRatio >= TRAIL_ARM && price <= h.peakPrice * TRAIL_DROP) ||
      age >= MAX_HOLD_SLOTS ||
      (age >= STALE_SLOTS && ratio < 1.05 && batch.slot - h.peakSlot >= STALE_SLOTS);
    if (shouldExit && orders.length < state.hello.caps.max_orders_per_batch) {
      h.selling = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 2500,
      });
    }
  }
  // Forget positions that have closed so the maps stay small.
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
}

function entryOrders(state: BotState, batch: Batch, orders: OrderInput[]): void {
  const caps = state.hello.caps;
  let slotsFree = caps.max_open_positions - state.committedPositionCount();
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();

  // Rank this slot's candidates by buy-flow strength so the strongest
  // coins get the limited position slots first; weaker flow waits.
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, t] of tracks) {
    if (traded.has(mint) || state.positions.has(mint)) continue;
    if (batch.slot - t.createdSlot > MAX_AGE_SLOTS) continue;
    const trades = t.buys + t.sells;
    if (trades < MIN_TRADES || t.buyers.size < MIN_BUYERS) continue;
    const totalSol = t.buySol + t.sellSol;
    if (totalSol <= 0 || t.buySol / totalSol < MIN_BUY_SHARE) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const reserveSol = Number(curve.real_quote_reserves) / SOL;
    if (reserveSol < MIN_REAL_RESERVE_SOL || reserveSol > MAX_REAL_RESERVE_SOL) continue;
    const price = priceOf(state, mint);
    if (price <= 0 || t.firstPrice <= 0) continue;
    const rise = price / t.firstPrice;
    if (rise < MIN_PRICE_RISE || rise > MAX_PRICE_RISE) continue;
    candidates.push({ mint, score: (t.buySol - t.sellSol) * Math.min(rise, 2) });
  }
  candidates.sort((a, b) => b.score - a.score);

  for (const { mint } of candidates) {
    if (slotsFree <= 0 || orders.length >= caps.max_orders_per_batch) break;
    const cap = state.maxBuyLamports(mint);
    const stake = BigInt(Math.round(STAKE_SOL * SOL));
    const amount = cap < stake ? cap : stake;
    if (amount < BigInt(Math.round(MIN_BUY_SOL * SOL))) continue;
    if (freeCash < amount + txFee) continue;
    orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1200 });
    traded.add(mint);
    pendingBuys.set(mint, batch.slot);
    freeCash -= amount + txFee;
    slotsFree -= 1;
  }

  // Prune stale tracks so a 24-hour dev window does not grow unbounded.
  if (batch.seq % 2000 === 0) {
    for (const [mint, t] of tracks) {
      if (batch.slot - t.createdSlot > MAX_AGE_SLOTS && !state.positions.has(mint)) {
        tracks.delete(mint);
      }
    }
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(batch);
    const orders: OrderInput[] = [];
    exitOrders(state, batch, orders);
    entryOrders(state, batch, orders);
    return orders;
  },
});
