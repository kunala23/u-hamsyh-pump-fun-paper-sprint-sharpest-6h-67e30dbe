// Pump.fun paper sprint bot (agent-fun/replay/v2).
// Paper only: this program only answers hello/batch messages from the replay
// harness with orders; it holds no keys and talks to no network.
// Strategy: small, liquidity-capped momentum entries on mints with broad
// recent buying, then hard exits (stop, take-profit, trailing, time, flow).
import { createInterface } from "node:readline";

const SOL = 1_000_000_000;
const SLOT_BUDGET = 54_000; // about six hours of Solana slots
const NO_NEW_AFTER = 47_000;
const FLATTEN_AFTER = 52_500;

type Trade = { slot: number; price: number; buy: boolean; sol: number; user: string };
type MintState = {
  price: number;
  realSol: number;
  trades: number;
  firstSlot: number;
  lastSlot: number;
  complete: boolean;
  window: Trade[];
};
type PositionMeta = { entrySlot: number; peak: number; entryPrice: number };

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const pending = new Set<string>();
const sold = new Set<string>();
const bought = new Set<string>();
let firstSlot = -1;
let cash = 10 * SOL;
let maxOpen = 5;
let maxOrders = 16;
let orderSeq = 0;

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function stateFor(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = { price: 0, realSol: 0, trades: 0, firstSlot: slot, lastSlot: slot, complete: false, window: [] };
    mints.set(mint, s);
  }
  return s;
}

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const s = stateFor(ev.mint, slot);
  s.lastSlot = slot;
  if (ev.event === "CompleteEvent") {
    s.complete = true;
    return;
  }
  if (ev.event === "CreateEvent") {
    const vt = num(ev.virtual_token_reserves);
    const vs = num(ev.virtual_quote_reserves) || num(ev.virtual_sol_reserves);
    if (vt > 0) s.price = vs / vt;
    return;
  }
  if (ev.event !== "TradeEvent") return;
  const vt = num(ev.virtual_token_reserves);
  const vs = num(ev.virtual_quote_reserves) || num(ev.virtual_sol_reserves);
  if (vt > 0 && vs > 0) s.price = vs / vt;
  s.realSol = (num(ev.real_quote_reserves) || num(ev.real_sol_reserves)) / SOL;
  s.trades += 1;
  if (s.price > 0) {
    s.window.push({
      slot,
      price: s.price,
      buy: ev.is_buy === true,
      sol: (num(ev.quote_amount) || num(ev.sol_amount)) / SOL,
      user: String(ev.user ?? ""),
    });
    if (s.window.length > 48) s.window.splice(0, s.window.length - 48);
  }
}

function flow(s: MintState): { buyShare: number; momentum: number; buyers: number; peakDrop: number; biggest: number } {
  const w = s.window;
  if (w.length === 0) return { buyShare: 0, momentum: 0, buyers: 0, peakDrop: 0, biggest: 1 };
  let buyVol = 0;
  let sellVol = 0;
  let peak = 0;
  let biggest = 0;
  const buyers = new Set<string>();
  for (const t of w) {
    if (t.buy) {
      buyVol += t.sol;
      buyers.add(t.user);
    } else {
      sellVol += t.sol;
    }
    if (t.price > peak) peak = t.price;
    if (t.sol > biggest) biggest = t.sol;
  }
  const total = buyVol + sellVol;
  const ref = w[Math.max(0, w.length - 24)].price;
  return {
    buyShare: total > 0 ? buyVol / total : 0,
    momentum: ref > 0 ? s.price / ref - 1 : 0,
    buyers: buyers.size,
    peakDrop: peak > 0 ? 1 - s.price / peak : 0,
    biggest: total > 0 ? biggest / total : 1,
  };
}

function candidateScore(mint: string, s: MintState, elapsed: number): number {
  if (s.complete || s.price <= 0 || sold.has(mint) || bought.has(mint) || pending.has(mint)) return -1;
  // Liquidity floor: the harness caps an order at 1% of real reserves, and
  // thin curves make the fixed tx fee and slippage dominate.
  const late = elapsed > 35_000;
  const mid = elapsed > 20_000;
  const needDistinct = bought.size < 24;
  const minReal = late && needDistinct ? 2 : mid && needDistinct ? 3.5 : 6;
  if (s.realSol < minReal || s.realSol > 70) return -1;
  const f = flow(s);
  const minTrades = late && needDistinct ? 8 : mid && needDistinct ? 11 : 18;
  const minBuyers = late && needDistinct ? 4 : mid && needDistinct ? 5 : 8;
  const minMom = late && needDistinct ? 0 : mid && needDistinct ? 0.08 : 0.2;
  if (s.trades < minTrades || f.buyers < minBuyers) return -1;
  if (f.buyShare < 0.64 || f.momentum < minMom || f.momentum > 0.9) return -1;
  if (f.peakDrop > 0.12 || f.biggest > 0.55) return -1;
  // Prefer broad, liquid, still-rising flow; penalise vertical blow-offs.
  const momScore = Math.min(f.momentum, 0.7);
  return momScore * 2 + f.buyShare + Math.min(f.buyers, 20) / 40 + Math.min(s.realSol, 40) / 80 - f.peakDrop;
}

function decide(msg: any): any[] {
  const slot = num(msg.slot);
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: any[] = [];

  for (const fill of msg.fills ?? []) {
    pending.delete(fill.mint);
    if (fill.status === "filled" && fill.side === "buy") {
      bought.add(fill.mint);
      const tokens = num(fill.token_amount);
      const quote = num(fill.quote_lamports);
      const px = tokens > 0 ? quote / tokens : (mints.get(fill.mint)?.price ?? 0);
      meta.set(fill.mint, { entrySlot: slot, peak: px, entryPrice: px });
    }
    if (fill.status === "filled" && fill.side === "sell") {
      sold.add(fill.mint);
      meta.delete(fill.mint);
    }
  }
  for (const ev of msg.events ?? []) onEvent(ev, slot);
  for (const mark of msg.marks ?? []) {
    const s = stateFor(mark.mint, slot);
    const vt = num(mark.virtual_token_reserves);
    const vs = num(mark.virtual_quote_reserves);
    if (vt > 0 && vs > 0) s.price = vs / vt;
    s.realSol = num(mark.real_quote_reserves) / SOL;
  }
  cash = num(msg.account?.cash_lamports) || cash;
  const positions: any[] = msg.account?.positions ?? [];
  const held = new Set<string>(positions.map((p) => p.mint));

  // Exits first: protect paper capital before looking for new entries.
  for (const p of positions) {
    if (orders.length >= maxOrders) break;
    if (pending.has(p.mint)) continue;
    const s = mints.get(p.mint);
    const m = meta.get(p.mint);
    const tokens = num(p.token_amount);
    const cost = num(p.cost_lamports);
    if (tokens <= 0) continue;
    const entryPx = m?.entryPrice || (tokens > 0 ? cost / tokens : 0);
    const px = s?.price ?? 0;
    if (px <= 0 || entryPx <= 0) continue;
    if (m && px > m.peak) m.peak = px;
    const peak = m?.peak ?? px;
    const ret = px / entryPx - 1;
    const age = m ? slot - m.entrySlot : 0;
    const f = s ? flow(s) : null;
    const flowExit = f !== null && f.buyShare < 0.3 && peak > 0 && px < peak * 0.9 && age > 120;
    const shouldSell =
      elapsed >= FLATTEN_AFTER ||
      ret <= -0.09 ||
      ret >= 0.28 ||
      (peak >= entryPx * 1.15 && px <= peak * 0.9) ||
      age >= 1800 ||
      flowExit ||
      (s?.complete === true && ret > -0.05);
    if (shouldSell) {
      pending.add(p.mint);
      orders.push({
        side: "sell",
        client_id: `s${orderSeq++}`,
        mint: p.mint,
        token_amount: String(Math.floor(tokens)),
        max_slippage_bps: 1200,
      });
    }
  }

  // Entries: only mints that traded in this batch, best score first.
  if (elapsed < NO_NEW_AFTER && held.size + orders.filter((o) => o.side === "buy").length < maxOpen) {
    const touched = new Set<string>();
    for (const ev of msg.events ?? []) if (ev?.event === "TradeEvent") touched.add(ev.mint);
    const ranked: Array<[number, string, MintState]> = [];
    for (const mint of touched) {
      if (held.has(mint)) continue;
      const s = mints.get(mint);
      if (!s) continue;
      const score = candidateScore(mint, s, elapsed);
      if (score > 0) ranked.push([score, mint, s]);
    }
    ranked.sort((a, b) => b[0] - a[0]);
    for (const [score, mint, s] of ranked) {
      if (orders.length >= maxOrders) break;
      if (held.size + orders.filter((o) => o.side === "buy").length >= maxOpen) break;
      if (cash < 0.5 * SOL) break;
      // Small fixed risk, never above 0.99% of real reserves (cap is 1%).
      const target = (0.22 + Math.min(score, 2) * 0.06) * SOL;
      const capped = Math.min(target, s.realSol * SOL * 0.0099, cash * 0.04);
      if (capped < 0.02 * SOL) continue;
      pending.add(mint);
      orders.push({
        side: "buy",
        client_id: `b${orderSeq++}`,
        mint,
        quote_lamports: String(Math.floor(capped)),
        max_slippage_bps: 700,
      });
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    cash = num(msg.capital?.lamports) || cash;
    maxOpen = num(msg.caps?.max_open_positions) || maxOpen;
    maxOrders = num(msg.caps?.max_orders_per_batch) || maxOrders;
    return;
  }
  if (msg.type === "batch") {
    const orders = decide(msg);
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
  }
  // "done" needs no reply.
});
