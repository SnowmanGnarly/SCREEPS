// Market automation (Phase 6): sells each owned room's surplus mineral to the best profitable buy
// order. The exported signatures are the contract the Lead's wiring depends on (EmpireManager
// "market" step, HUD, hauler staging) — keep them.
//
// Rules: only the room's own mineral type (even once the mineral is depleted), only stock above
// CONFIG.minerals.reserve plus what sister lab rooms still need of it (TerminalManager
// mineralShareNeed — never sell a mineral a sister room is short of), in batches of
// CONFIG.market.batch. Never sells energy or any other resource, never buys, never creates
// orders. A deal needs price history for the resource (no
// history = no sale) and must clear max(minPrice, historyFloor × recent average) per unit *net* of
// the transaction's energy cost, valued at the energy market price.
//
// Runs every CONFIG.market.intervalTicks, on terminal-balancing ticks but before balancing (see
// EmpireManager): a deal sets terminalUsed, so balancing skips that terminal for this run. A deal's
// energy cost must leave at least CONFIG.market.minTerminalEnergy in the terminal.
// getAllOrders / getHistory are only called on run ticks and only for rooms that pass the cheap
// checks first. All state is heap only (status + price caches); nothing is written to Memory.

import { CONFIG } from "../config";
import { count } from "../utils/telemetry";
import { logError, logInfo, logWarn } from "../utils/logger";
import { getRoomState, type RoomState } from "./roomState";
import { mineralShareNeed, storedResource } from "./TerminalManager";

export interface MarketStatus {
  tick: number;
  /** Game.market.credits at the last run. */
  credits: number;
  /** Deals made since the last global reset. */
  sales: number;
  /** Gross credits earned (price × amount) since the last global reset. */
  earned: number;
  /** Most recent sale. */
  last?: { room: string; resource: string; amount: number; price: number; tick: number };
}

/** The engine refuses more than this many deals per tick (ERR_FULL). */
const MAX_DEALS_PER_TICK = 10;
/** Days of price history (most recent first) averaged into the reference price. */
const HISTORY_DAYS = 3;
/** Staging loads smaller than this aren't worth a hauler trip. */
const MIN_STAGE = 100;

/** Empire-wide status since the last global reset. Heap only. */
let status: MarketStatus | undefined;

interface CachedPrice {
  /** undefined = no usable history. */
  value: number | undefined;
  tick: number;
}

/** Volume-weighted recent average price per resource. Heap only, refreshed every historyTtl. */
const referencePrices = new Map<MarketResourceConstant, CachedPrice>();
/** Latest average energy price (values the transaction cost). Heap only. */
let energyPriceCache: CachedPrice | undefined;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isFresh(c: CachedPrice | undefined): c is CachedPrice {
  return c !== undefined && Game.time - c.tick < CONFIG.market.historyTtl;
}

/** Usable daily history entries for a resource, most recent first. */
function recentHistory(resource: MarketResourceConstant): PriceHistory[] {
  const history = Game.market.getHistory(resource);
  if (!Array.isArray(history)) return [];
  return history
    .filter((h) => Number.isFinite(h.avgPrice) && h.avgPrice > 0 && Number.isFinite(h.volume) && h.volume > 0)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
}

/** Volume-weighted average price of the most recent few days (undefined = no history). */
function referencePrice(resource: MarketResourceConstant): number | undefined {
  const cached = referencePrices.get(resource);
  if (isFresh(cached)) return cached.value;
  let volume = 0;
  let value = 0;
  for (const h of recentHistory(resource).slice(0, HISTORY_DAYS)) {
    volume += h.volume;
    value += h.avgPrice * h.volume;
  }
  const price = volume > 0 ? value / volume : undefined;
  referencePrices.set(resource, { value: price, tick: Game.time });
  return price;
}

/** Credits per unit of energy: latest daily average, else CONFIG.market.energyPriceFallback. */
function energyPrice(): number {
  let cached = energyPriceCache;
  if (!isFresh(cached)) {
    cached = { value: recentHistory(RESOURCE_ENERGY)[0]?.avgPrice, tick: Game.time };
    energyPriceCache = cached;
  }
  return cached.value ?? CONFIG.market.energyPriceFallback;
}

/**
 * Stock of the room's mineral the market may count: terminal + storage minus what other owned lab
 * rooms still need of it (mineral sharing ships that first). Selling and staging both need
 * sellableStock ≥ minerals.reserve + batch and sell at most sellableStock − reserve.
 */
function sellableStock(state: RoomState, type: MineralConstant): number {
  return storedResource(state, type) - mineralShareNeed(state.room.name, type);
}

function currentStatus(): MarketStatus {
  if (status === undefined) status = { tick: Game.time, credits: Game.market.credits, sales: 0, earned: 0 };
  return status;
}

/** Compact price for log lines: at most 3 decimals, no trailing zeros. */
function fmtPrice(p: number): string {
  return String(Number(p.toFixed(3)));
}

// ---------------------------------------------------------------------------
// Selling
// ---------------------------------------------------------------------------

/** Per-run scratch state, shared by all rooms in one run. */
interface RunCtx {
  /** Buy orders per resource, fetched at most once per run. */
  orders: Map<MarketResourceConstant, Order[]>;
  /** Amount already dealt per order this run (order amounts only update next tick). */
  taken: Map<string, number>;
  /** Our own orders (never deal with ourselves); read lazily. */
  own: { [id: string]: Order } | undefined;
  deals: number;
}

interface Offer {
  order: Order;
  roomName: string;
  amount: number;
  cost: number;
  net: number;
}

function buyOrders(ctx: RunCtx, type: MarketResourceConstant): Order[] {
  let orders = ctx.orders.get(type);
  if (orders === undefined) {
    orders = Game.market.getAllOrders({ type: ORDER_BUY, resourceType: type });
    if (!Array.isArray(orders)) orders = [];
    ctx.orders.set(type, orders);
  }
  return orders;
}

function ownOrders(ctx: RunCtx): { [id: string]: Order } {
  if (ctx.own === undefined) ctx.own = Game.market.orders ?? {};
  return ctx.own;
}

/** Best buy order for up to `maxAmount` units that clears `floor` net per unit (undefined = none). */
function bestOffer(
  ctx: RunCtx,
  roomName: string,
  type: MarketResourceConstant,
  maxAmount: number,
  energy: number,
  floor: number,
): Offer | undefined {
  const minAmount = CONFIG.market.minTerminalStock;
  const ePrice = energyPrice();
  const own = ownOrders(ctx);
  let best: Offer | undefined;
  for (const order of buyOrders(ctx, type)) {
    const to = order.roomName;
    if (to === undefined || order.type !== ORDER_BUY || order.resourceType !== type) continue;
    // Net per unit never exceeds the gross price: skip cheap orders before costing them.
    if (!(order.price > 0) || order.price < floor || own[order.id] !== undefined) continue;
    const available = Math.min(order.remainingAmount, order.amount) - (ctx.taken.get(order.id) ?? 0);
    const amount = Math.floor(Math.min(maxAmount, available));
    if (amount < minAmount) continue;
    const cost = Game.market.calcTransactionCost(amount, roomName, to);
    if (cost > energy) continue;
    const net = order.price - (cost * ePrice) / amount;
    if (net < floor) continue;
    if (best === undefined || net > best.net || (net === best.net && amount > best.amount)) {
      best = { order, roomName: to, amount, cost, net };
    }
  }
  return best;
}

/** Try one sale from this room: "dealt", "skip" (nothing / failed) or "full" (tick's deal cap hit). */
function sellFromRoom(room: Room, ctx: RunCtx): "dealt" | "skip" | "full" {
  const cfg = CONFIG.market;
  const state = getRoomState(room);
  const terminal = state.terminal;
  if (terminal === undefined || terminal.cooldown > 0 || state.terminalUsed) return "skip";
  // Energy the deal may spend: haulers keep the terminal at terminal.energyTarget and restock it.
  const energy = terminal.store.getUsedCapacity(RESOURCE_ENERGY) - cfg.minTerminalEnergy;
  if (energy <= 0) return "skip";
  const mineral = state.mineral;
  if (mineral === undefined) return "skip";

  const type = mineral.mineralType;
  const reserve = CONFIG.minerals.reserve;
  const stock = sellableStock(state, type);
  if (stock < reserve + cfg.batch) return "skip";
  const inTerminal = terminal.store.getUsedCapacity(type);
  // Not enough in the terminal yet: haulers stage it from storage (marketStagingNeed).
  if (inTerminal < cfg.minTerminalStock) return "skip";
  const maxAmount = Math.min(cfg.batch, inTerminal, stock - reserve);
  if (maxAmount < cfg.minTerminalStock) return "skip";

  const reference = referencePrice(type);
  if (reference === undefined) return "skip"; // no history = no sale
  const floor = Math.max(cfg.minPrice[type] ?? 0, cfg.historyFloor * reference);

  const offer = bestOffer(ctx, room.name, type, maxAmount, energy, floor);
  if (offer === undefined) return "skip";

  const { order, amount, cost, net } = offer;
  const result = Game.market.deal(order.id, amount, room.name);
  if (result !== OK) {
    logWarn(
      `market:deal:${room.name}:${result}`,
      `market: deal ${order.id} (${amount} ${type} from ${room.name} → ${offer.roomName} @${fmtPrice(order.price)}) failed (${result})`,
    );
    return result === ERR_FULL ? "full" : "skip";
  }

  // One terminal action per tick: TerminalManager / LabManager must not reuse this terminal now.
  state.terminalUsed = true;
  ctx.deals++;
  ctx.taken.set(order.id, (ctx.taken.get(order.id) ?? 0) + amount);
  const s = currentStatus();
  s.sales++;
  s.earned += order.price * amount;
  s.last = { room: room.name, resource: type, amount, price: order.price, tick: Game.time };
  count(room.name, "ms", amount);
  count(room.name, "mc", order.price * amount);
  logInfo(
    `market: sold ${amount} ${type} from ${room.name} → ${offer.roomName} @${fmtPrice(order.price)} (net ${fmtPrice(net)}/u, ${cost}e cost)`,
  );
  return "dealt";
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Empire-level step (profiled as "market"). */
export function runMarket(): void {
  const cfg = CONFIG.market;
  if (!cfg.enabled || (Game.time - cfg.tickOffset) % cfg.intervalTicks !== 0) return;

  const s = currentStatus();
  s.tick = Game.time;
  s.credits = Game.market.credits;

  const ctx: RunCtx = { orders: new Map(), taken: new Map(), own: undefined, deals: 0 };
  for (const name in Game.rooms) {
    if (ctx.deals >= MAX_DEALS_PER_TICK) break;
    const room = Game.rooms[name];
    if (room === undefined || room.controller?.my !== true) continue;
    try {
      // At most one deal per room per run.
      if (sellFromRoom(room, ctx) === "full") break;
    } catch (err) {
      logError(`market ${name}`, err);
    }
  }
}

/** Latest status for the HUD (undefined until the market has run or when disabled). */
export function marketStatus(): MarketStatus | undefined {
  return CONFIG.market.enabled ? status : undefined;
}

/**
 * Mineral the room's haulers should move from storage into the terminal so it can be sold in a
 * clean batch (undefined = nothing to stage). Track B's hauler serves it after its lab tasks.
 */
export function marketStagingNeed(state: RoomState): { resource: ResourceConstant; amount: number } | undefined {
  const cfg = CONFIG.market;
  if (!cfg.enabled) return undefined;
  const { terminal, storage, mineral } = state;
  if (terminal === undefined || storage === undefined || !storage.my || mineral === undefined) return undefined;

  const type = mineral.mineralType;
  if (sellableStock(state, type) < CONFIG.minerals.reserve + cfg.batch) return undefined;
  const inTerminal = terminal.store.getUsedCapacity(type);
  if (inTerminal >= cfg.batch) return undefined;
  const amount = Math.min(cfg.batch - inTerminal, storage.store.getUsedCapacity(type), terminal.store.getFreeCapacity());
  return amount >= MIN_STAGE ? { resource: type, amount } : undefined;
}
