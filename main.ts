// Six-Hour Pump.fun Paper Trading Sprint — "Tiny Sniper".
//
// Idea (from the dev dataset, not from any other bot): most pump.fun coins
// die within minutes, but the ones that run announce themselves in their
// first dozen trades — several distinct buyers, strong buy flow, and little
// early selling. This bot buys that early window at a deliberately small
// size (0.015 SOL — the 1% real-reserve cap only allows small buys that
// early anyway), lets winners run on a wide trailing stop with a
// take-profit ladder, cuts losers on a hard stop, and never pyramids:
// simulation showed adds into strength lose money on this dataset.
// It trades broadly (100+ coins) because no single filter reliably picks
// the runners; the edge, such as it is, is breadth plus letting the few
// big winners pay for the many small losers.
//
// Deterministic by construction: a pure function of the batches — no clock,
// no randomness, no I/O, no network. All money math is BigInt lamports;
// price ratios are plain numbers derived from the same inputs every run.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from "./vendor/makefun-bot.ts";

// ---------------------------------------------------------------- tuning
// Revised after offline simulation sweeps (see HANDOFF-REPORT.md): the
// smaller, earlier, broader variant lost the least. Every directional
// variant lost money on dev; this one lost least (sim -0.17 SOL) by
// trading many coins at 0.015 SOL with a wide trail, instead of fewer
// coins at 0.07 SOL. Size floor is exactly the 0.01 SOL guardrail.
const SIZE_LAMPORTS = 15_000_000n; // 0.015 SOL target buy (cap-limited below)
const MIN_SIZE_LAMPORTS = 10_000_000n; // 0.01 SOL — the guardrail round-trip floor
const MAX_BUYS_PER_COIN = 1; // no pyramid: adds lost money in simulation
const PYRAMID_RET_BPS = 5000; // unused while MAX_BUYS_PER_COIN is 1
const PYRAMID_MIN_BUY60_LAMPORTS = 800_000_000n; // 0.8 SOL of buys in last 60 slots

// Entry window (slots are ~0.4s; 300 slots is about two minutes).
const MAX_ENTRY_AGE_SLOTS = 300;
const MAX_ENTRY_TRADES = 30;
const MIN_ENTRY_TRADES = 2;
const MIN_BUYERS = 2;
const MIN_REAL_SOL_LAMPORTS = 1_000_000_000n; // real reserve >= 1.0 SOL
const MIN_RET0_BPS = -500; // price down at most -5% from its first price...
const MAX_RET0_BPS = 2000; // ... and up at most +20% (do not chase the top)
const MIN_BUY60_LAMPORTS = 500_000_000n; // >= 0.5 SOL bought in last 60 slots
const MAX_SELL60_LAMPORTS = 500_000_000n; // <= 0.5 SOL sold in last 60 slots
const FLOW_WINDOW_SLOTS = 60;

// Exits (bps of entry price / peak price).
const STOP_BPS = 2500; // -25% hard stop
const TRAIL_BPS = 4000; // -40% from the peak since entry
const TP1_BPS = 10000; // +100%: sell a third
const TP1_FRAC_BPS = 3333;
const TP2_BPS = 30000; // +300%: sell half of what is left
const TP2_FRAC_BPS = 5000;
const MAX_HOLD_SLOTS = 1500; // flat positions are closed after this (runners exempt)
const HOLD_MIN_RET_BPS = 3000; // ... a position up >= +30% is a runner: keep it
const STALE_SLOTS = 600; // no new high for this long and not up much: exit
const STALE_RET_BPS = 1000;

const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2000;

// ---------------------------------------------------------------- per-coin tape
interface FlowTrade {
  slot: number;
  sol: bigint; // lamports
  isBuy: boolean;
}

interface CoinTape {
  createdSlot: number | null;
  creator: string | null;
  firstPrice: number | null; // lamports per token at first sight
  trades: number;
  buyers: Set<string>;
  flow: FlowTrade[]; // recent trades, pruned to the flow window
  creatorSold: boolean;
  complete: boolean;
}

interface Held {
  peak: number; // best price (lamports/token) seen while holding
  lastHighSlot: number;
  entrySlot: number;
  buys: number;
  tp1Done: boolean;
  tp2Done: boolean;
}

const tapes = new Map<string, CoinTape>();
const held = new Map<string, Held>();

function priceOf(vs: bigint, vt: bigint): number {
  if (vt <= 0n || vs <= 0n) return 0;
  return Number(vs) / Number(vt);
}

function tapeFor(mint: string): CoinTape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      creator: null,
      firstPrice: null,
      trades: 0,
      buyers: new Set<string>(),
      flow: [],
      creatorSold: false,
      complete: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

function buySell60(t: CoinTape, slot: number): [bigint, bigint] {
  let buy = 0n;
  let sell = 0n;
  const from = slot - FLOW_WINDOW_SLOTS;
  for (const f of t.flow) {
    if (f.slot <= from) continue;
    if (f.isBuy) buy += f.sol;
    else sell += f.sol;
  }
  return [buy, sell];
}

// ---------------------------------------------------------------- the bot
await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Fold this batch's events into the tapes first.
    for (const e of batch.events) {
      const t = tapeFor(e.mint);
      if (e.event === "CreateEvent") {
        if (t.createdSlot === null) t.createdSlot = e.slot;
        t.creator = e.creator;
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice === null && p > 0) t.firstPrice = p;
      } else if (e.event === "TradeEvent") {
        const p = priceOf(BigInt(e.virtual_sol_reserves), BigInt(e.virtual_token_reserves));
        if (t.firstPrice === null && p > 0) t.firstPrice = p;
        t.trades += 1;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          if (t.buyers.size < 64) t.buyers.add(e.user);
        } else if (e.user === e.creator) {
          t.creatorSold = true;
        }
        t.flow.push({ slot: e.slot, sol, isBuy: e.is_buy });
        if (t.flow.length > 240) t.flow.splice(0, t.flow.length - 240);
      } else {
        t.complete = true;
      }
    }

    // Which mints already have an order in flight? Never stack orders on
    // the same mint: a pending buy means "already entering", a pending
    // sell means "already exiting" (the fill lands 2 slots later).
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      if (p.order.side === "buy") pendingBuy.add(p.order.mint);
      else pendingSell.add(p.order.mint);
    }

    // Drop bookkeeping for positions that are gone.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }

    // ---- exits (and pyramid adds) on what we hold ---------------------
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      const tokens = pos.token_amount;
      if (tokens <= 0n) continue;
      const entryPrice = Number(pos.cost_lamports) / Number(tokens); // lamports/token, fees in
      if (entryPrice <= 0) continue;

      let h = held.get(mint);
      if (h === undefined) {
        h = { peak: price, lastHighSlot: slot, entrySlot: slot, buys: 1, tp1Done: false, tp2Done: false };
        held.set(mint, h);
      }
      if (price > h.peak) {
        h.peak = price;
        h.lastHighSlot = slot;
      }
      const retBps = Math.floor(((price - entryPrice) / entryPrice) * 10000);
      const ddBps = Math.floor(((price - h.peak) / h.peak) * 10000);
      const age = slot - h.entrySlot;
      const stale = slot - h.lastHighSlot;
      const tape = tapes.get(mint);

      if (pendingSell.has(mint)) continue; // exit already in flight

      let fracBps = 0;
      if (retBps <= -STOP_BPS) fracBps = 10000;
      else if (ddBps <= -TRAIL_BPS) fracBps = 10000;
      else if (tape !== undefined && tape.creatorSold) fracBps = 10000;
      else if (age > MAX_HOLD_SLOTS && retBps < HOLD_MIN_RET_BPS) fracBps = 10000;
      else if (stale > STALE_SLOTS && retBps < STALE_RET_BPS) fracBps = 10000;
      else if (retBps >= TP2_BPS && !h.tp2Done) {
        fracBps = TP2_FRAC_BPS;
        h.tp2Done = true;
      } else if (retBps >= TP1_BPS && !h.tp1Done) {
        fracBps = TP1_FRAC_BPS;
        h.tp1Done = true;
      }

      if (fracBps > 0) {
        const amount = fracBps >= 10000 ? tokens : (tokens * BigInt(fracBps)) / 10000n;
        if (amount > 0n) {
          orders.push({ side: "sell", mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
          pendingSell.add(mint);
        }
        continue;
      }

      // Pyramid: one add into a proven runner while buy flow is still hot.
      if (h.buys < MAX_BUYS_PER_COIN && !pendingBuy.has(mint) && retBps >= PYRAMID_RET_BPS) {
        if (tape !== undefined && !tape.creatorSold) {
          const [buy60] = buySell60(tape, slot);
          if (buy60 >= PYRAMID_MIN_BUY60_LAMPORTS) {
            const cap = state.maxBuyLamports(mint);
            let size = SIZE_LAMPORTS < cap ? SIZE_LAMPORTS : cap;
            size = (size * 95n) / 100n;
            if (size >= MIN_SIZE_LAMPORTS && size <= state.freeCashLamports()) {
              orders.push({ side: "buy", mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
              pendingBuy.add(mint);
              h.buys += 1;
            }
          }
        }
      }
    }

    // ---- fresh entries ---------------------------------------------------
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (state.committedPositionCount() < state.hello.caps.max_open_positions && orders.length < maxOrders) {
      interface Cand {
        mint: string;
        buy60: bigint;
        ret0Bps: number;
      }
      const cands: Cand[] = [];
      for (const [mint, t] of tapes) {
        if (t.complete || state.positions.has(mint) || pendingBuy.has(mint)) continue;
        if (t.createdSlot === null) continue;
        if (slot - t.createdSlot > MAX_ENTRY_AGE_SLOTS) continue;
        if (t.trades < MIN_ENTRY_TRADES || t.trades > MAX_ENTRY_TRADES) continue;
        if (t.buyers.size < MIN_BUYERS) continue;
        if (t.creatorSold) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.real_quote_reserves < MIN_REAL_SOL_LAMPORTS) continue;
        if (t.firstPrice === null || t.firstPrice <= 0) continue;
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0) continue;
        const ret0Bps = Math.floor(((price - t.firstPrice) / t.firstPrice) * 10000);
        if (ret0Bps < MIN_RET0_BPS || ret0Bps > MAX_RET0_BPS) continue;
        const [buy60, sell60] = buySell60(t, slot);
        if (buy60 < MIN_BUY60_LAMPORTS) continue;
        if (sell60 > MAX_SELL60_LAMPORTS) continue;
        if (buy60 < sell60) continue; // buys must dominate sells in the window
        cands.push({ mint, buy60, ret0Bps });
      }
      // Strongest recent buy flow first; mint string breaks ties so the
      // order is identical on every run.
      cands.sort((a, b) => {
        if (a.buy60 !== b.buy60) return a.buy60 > b.buy60 ? -1 : 1;
        if (a.ret0Bps !== b.ret0Bps) return b.ret0Bps - a.ret0Bps;
        return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
      });
      for (const c of cands) {
        if (orders.length >= maxOrders) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === "buy").length >= state.hello.caps.max_open_positions) break;
        const cap = state.maxBuyLamports(c.mint);
        let size = SIZE_LAMPORTS < cap ? SIZE_LAMPORTS : cap;
        size = (size * 95n) / 100n;
        if (size < MIN_SIZE_LAMPORTS) continue;
        if (size > state.freeCashLamports()) continue;
        orders.push({ side: "buy", mint: c.mint, quote_lamports: size, max_slippage_bps: BUY_SLIPPAGE_BPS });
        pendingBuy.add(c.mint);
      }
    }

    return orders;
  },
});
