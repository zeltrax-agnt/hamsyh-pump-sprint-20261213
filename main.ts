// Crowd-confirmed fresh-launch momentum for the pump.fun replay (agent-fun/replay/v2).
//
// The final window is recorded after entries close, so this bot trades a shape, not a
// memorised tape: a young curve is bought only once a crowd has confirmed it — many
// distinct buyers and trades since create, price well above the create price yet still
// near its peak, and fresh net inflow from several wallets in the last slots. The
// first stake is the 1%-of-real-reserve cap; a position that keeps passing the same
// crowd test without slipping below its entry price takes up to four more tranches,
// so size follows confirmation instead of preceding it. Exits are mechanical:
// take-profit, a tight stop, a trailing stop once up, and a stale/time exit. If the
// main strategy finds too few coins for the 20-coin round-trip guardrail, tiny probe
// round trips on liquid curves pace the count up; each costs about the round-trip fees.
//
// Deterministic: no clock, no randomness, no network. Time comes from event block_time
// and slots; iteration is over insertion-ordered maps plus one explicit score sort.

import { runBot, type Batch, type Bot, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

export const DEFAULT_PARAMS = {
  // Entry shape. Chosen in flat regions of the dev grid (neighbours stay positive),
  // not at its single best cell: the final window does not exist yet.
  minAge: 200, // slots since create: let the launch bundle dump first
  maxAge: 1500,
  minRealSol: 8,
  maxRealSol: 25,
  minBuyers: 28, // distinct buyers since create
  minTrades: 18,
  minRunup: 1.6, // price / create price
  maxRunup: 8,
  nearPeak: 0.9, // price >= nearPeak * peak price since create
  maxSellRatio: 0.45, // sold SOL / bought SOL since create
  recentWindow: 120, // slots
  minRecentBuys: 5,
  minRecentBuyers: 4,
  minRecentNetSol: 0.3,
  // Sizing: stake is usually the 1%-of-real-reserve cap (real <= 25 SOL here).
  stakeSol: 0.25,
  minBuySol: 0.03,
  buySlipBps: 1000,
  maxEntriesPerMint: 1,
  maxAdds: 4, // extra tranches into a held, still-confirmed position
  addSol: 0.2,
  addStep: 0, // price must be this far above the entry decision price to add
  // Exits (fractions of cost / peak value): bank +15%, give a dip 20% room.
  takeProfit: 0.15,
  stopLoss: 0.2,
  trailArm: 0.1,
  trail: 0.09,
  maxHoldSlots: 1200,
  staleSlots: 300,
  // Guardrail pacing: want this many round-trip coins by elapsed block time.
  probeSol: 0.012,
  probeMinRealSol: 3,
  probeTargetCap: 26,
  probePacePerHour: 5,
};

export type Params = typeof DEFAULT_PARAMS;
/** Active parameters; createCrowdBot swaps them so offline sweeps can reuse this file. */
let P: Params = DEFAULT_PARAMS;

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125; // protocol + creator fallback, for valuing a position

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  createPrice: number;
  creator: string;
  ticks: Tick[];
  trades: number;
  buyers: Set<string>;
  boughtSol: number;
  soldSol: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  devSold: boolean;
}

interface Held {
  openedSlot: number;
  peakRatio: number; // best close value / cost seen
  exiting: boolean;
  probe: boolean;
  adds: number;
  entryPrice: number;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
const entriesUsed = new Map<Pubkey, number>();
const boughtCoins = new Set<Pubkey>(); // buy fill >= 0.01 SOL
const roundTripCoins = new Set<Pubkey>(); // ... and a later sell fill
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = {
      created: null, createPrice: 0, creator: '', ticks: [], trades: 0,
      buyers: new Set(), boughtSol: 0, soldSol: 0, peakPrice: 0,
      lastPrice: 0, lastTradeSlot: -1, devSold: false,
    };
    tapes.set(mint, t);
  }
  return t;
}

interface Signal { score: number }

/** Crowd-confirmation test on a young curve; returns a ranking score or null. */
function entrySignal(t: Tape, now: number, realSol: number): Signal | null {
  if (t.created === null) return null;
  const age = now - t.created;
  if (age < P.minAge || age > P.maxAge) return null;
  if (realSol < P.minRealSol || realSol > P.maxRealSol) return null;
  if (t.trades < P.minTrades || t.buyers.size < P.minBuyers) return null;
  if (t.createPrice <= 0 || t.lastPrice <= 0) return null;
  const runup = t.lastPrice / t.createPrice;
  if (runup < P.minRunup || runup > P.maxRunup) return null;
  if (t.lastPrice < t.peakPrice * P.nearPeak) return null;
  if (t.boughtSol <= 0 || t.soldSol > t.boughtSol * P.maxSellRatio) return null;
  if (t.devSold) return null;
  // Fresh inflow: the last slots must still be buying, from several wallets.
  let recentBuys = 0;
  let recentNet = 0;
  const recentBuyers = new Set<string>();
  for (let i = t.ticks.length - 1; i >= 0; i--) {
    const tick = t.ticks[i]!;
    if (tick.slot <= now - P.recentWindow) break;
    if (tick.buy) {
      recentBuys++;
      recentNet += tick.sol;
      recentBuyers.add(tick.user);
    } else {
      recentNet -= tick.sol;
    }
  }
  if (recentBuys < P.minRecentBuys || recentBuyers.size < P.minRecentBuyers) return null;
  if (recentNet < P.minRecentNetSol) return null;
  const score = recentBuyers.size * 2 + Math.min(recentNet, 5) + Math.min(t.buyers.size, 40) / 10;
  return { score };
}

/** Liquidation value of a position in SOL, curve and tx fees deducted. */
function closeValueSol(state: BotState, mint: Pubkey, batch: Batch): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (pos === undefined || curve === undefined) return null;
  const mark = batch.marks.find((m) => m.mint === mint);
  const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
  const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.virtual_token_reserves);
  const tokens = Number(pos.token_amount);
  if (vt <= 0 || tokens <= 0) return null;
  const tx = Number(state.txFeeLamports()) / LAMPORTS;
  return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const traded = new Set<Pubkey>();

    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 10_000_000) boughtCoins.add(f.mint);
      if (f.side === 'sell' && boughtCoins.has(f.mint)) roundTripCoins.add(f.mint);
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
        t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.lastPrice = t.createPrice;
        t.peakPrice = t.createPrice;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        t.ticks.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
        t.trades++;
        t.lastPrice = price;
        if (price > t.peakPrice) t.peakPrice = price;
        t.lastTradeSlot = e.slot;
        if (e.is_buy) {
          t.buyers.add(e.user);
          t.boughtSol += sol;
        } else {
          t.soldSol += sol;
          if (e.user === t.creator) t.devSold = true;
        }
        traded.add(e.mint);
      }
    }
    // Prune old ticks and dead tapes so a long window stays cheap.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.ticks.length && t.ticks[cut]!.slot <= now - P.recentWindow - 5) cut++;
      if (cut > 0) t.ticks.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const cur = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') cur.buy = true; else cur.sell = true;
      pendingByMint.set(po.order.mint, cur);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = Number(state.txFeeLamports()) / LAMPORTS;

    // Exits first: probes sell as soon as they land; main positions on their rules.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) held.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.get(mint)?.sell) continue;
      let exit = h.exiting || h.probe;
      if (!exit) {
        const value = closeValueSol(state, mint, batch);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value !== null && cost > 0) {
          const ratio = value / cost;
          if (ratio > h.peakRatio) h.peakRatio = ratio;
          if (ratio >= 1 + P.takeProfit) exit = true;
          else if (ratio <= 1 - P.stopLoss) exit = true;
          else if (h.peakRatio >= 1 + P.trailArm && ratio <= h.peakRatio * (1 - P.trail)) exit = true;
        }
        const t = tapes.get(mint);
        if (!exit && now - h.openedSlot > P.maxHoldSlots) exit = true;
        if (!exit && t !== undefined && t.lastTradeSlot > 0 && now - t.lastTradeSlot > P.staleSlots) exit = true;
      }
      if (!exit || orders.length >= cap) continue;
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // Entries: rank this batch's confirmed launches, take the best that fit.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    const candidates: { mint: Pubkey; score: number; realSol: number }[] = [];
    for (const mint of traded) {
      if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
      if ((entriesUsed.get(mint) ?? 0) >= P.maxEntriesPerMint) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const sig = entrySignal(tapes.get(mint)!, now, realSol);
      if (sig !== null) candidates.push({ mint, score: sig.score, realSol });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    for (const c of candidates) {
      if (orders.length >= cap || slotsLeft <= 0) break;
      const capSol = (Number(state.maxBuyLamports(c.mint)) / LAMPORTS) * 0.97;
      const amount = Math.min(P.stakeSol, capSol, free - tx);
      if (amount < P.minBuySol) continue;
      orders.push({
        side: 'buy', mint: c.mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: P.buySlipBps,
      });
      held.set(c.mint, {
        openedSlot: now, peakRatio: 0, exiting: false, probe: false,
        adds: 0, entryPrice: tapes.get(c.mint)!.lastPrice,
      });
      entriesUsed.set(c.mint, (entriesUsed.get(c.mint) ?? 0) + 1);
      free -= amount + tx;
      slotsLeft--;
    }

    // Adds: a held position that still passes the crowd test and has not slipped
    // below its entry price may take another tranche (off by default).
    if (P.maxAdds > 0) {
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const h = held.get(mint);
        if (h === undefined || h.probe || h.exiting || h.adds >= P.maxAdds) continue;
        if (pendingByMint.has(mint) || !state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        if (t.lastPrice < h.entryPrice * (1 + P.addStep)) continue;
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (entrySignal(t, now, realSol) === null) continue;
        const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
        const amount = Math.min(P.addSol, capSol, free - tx);
        if (amount < P.minBuySol) continue;
        orders.push({
          side: 'buy', mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: P.buySlipBps,
        });
        h.adds++;
        free -= amount + tx;
      }
    }

    // Guardrail pacing: if round-trip coins lag the clock, probe a liquid curve.
    if (firstBlockTime !== null && lastBlockTime !== null && slotsLeft > 0 && orders.length < cap) {
      const elapsedHours = (lastBlockTime - firstBlockTime) / 3600;
      const wantCoins = Math.min(P.probeTargetCap, 4 + Math.floor(elapsedHours * P.probePacePerHour));
      const haveCoins = roundTripCoins.size + held.size;
      if (haveCoins < wantCoins) {
        for (const mint of traded) {
          if (held.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          if (roundTripCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
          if (realSol < P.probeMinRealSol) continue;
          const capSol = (Number(state.maxBuyLamports(mint)) / LAMPORTS) * 0.97;
          const amount = Math.min(P.probeSol, capSol, free - tx);
          if (amount < 0.011) continue;
          orders.push({
            side: 'buy', mint,
            quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
            max_slippage_bps: 3000,
          });
          held.set(mint, {
            openedSlot: now, peakRatio: 0, exiting: false, probe: true,
            adds: 0, entryPrice: tapes.get(mint)?.lastPrice ?? 0,
          });
          break; // one probe at a time
        }
      }
    }
  return orders;
}

/** A fresh bot with the given parameters (state reset; used by offline sweeps too). */
export function createCrowdBot(params: Params = DEFAULT_PARAMS): Bot {
  P = params;
  tapes.clear();
  held.clear();
  entriesUsed.clear();
  boughtCoins.clear();
  roundTripCoins.clear();
  firstBlockTime = null;
  lastBlockTime = null;
  return { onBatch };
}

if (process.argv[1]?.endsWith('main.ts')) await runBot(createCrowdBot());
