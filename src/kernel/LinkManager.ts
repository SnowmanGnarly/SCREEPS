// Link network (RCL 5+): link placement, per-tick transfers, HUD status. The exported
// runLinks / planLinkSites / linkStatus signatures are the contract the Lead's wiring depends on
// (RoomManager "links" step, ConstructionManager provider, HUD) — keep them.
//
// Roles come from the RoomState classification (controller link ≤3 of the controller, else hub
// link ≤2 of storage, else source link ≤2 of a source; with no hub link by then, the nearest
// leftover link within CONFIG.links.hubFallbackRange of storage is the hub). Energy flow:
//   harvesters → source links ──(controller link low)──→ controller link → upgraders
//                             └─(otherwise)───────────→ hub link → haulers → storage
//   storage → haulers → hub link → controller link   (controller link low and no source link ready)
// Without a hub link, source links top the controller link up instead (nothing else could use them).
// The hauler side lives in roles/hauler.ts and reuses the predicates exported below.
//
// Rooms may hold links from an older bot in arbitrary positions: placement counts every existing
// link (PlacementCtx.missing) and skips roles they already cover. Links in no role are left alone.
// State is heap-only (statuses Map); nothing is written to Memory.

import { CONFIG } from "../config";
import { isHubSlot, type Placement, type PlacementCtx, type XY } from "./layout";
import { claimDelivery, claimPickup, freeCapacity, getRoomState, type RoomState } from "./roomState";

export interface LinkStatus {
  tick: number;
  /** Our links in the room. */
  count: number;
  /** Energy in the controller link (undefined if there is none). */
  controllerEnergy?: number;
  /** Energy moved by transferEnergy this tick. */
  transferred: number;
  /** Short description of the last transfer, e.g. "src→ctl 400". */
  last?: string;
}

/** Per-room status from the latest runLinks. Heap only. */
const statuses = new Map<string, LinkStatus>();

// ---------------------------------------------------------------------------
// Shared predicates (also used by haulers, so both sides agree within a tick)
// ---------------------------------------------------------------------------

export function linkEnergy(link: StructureLink): number {
  return link.store.getUsedCapacity(RESOURCE_ENERGY);
}

/** Can send this tick: off cooldown and holding at least CONFIG.links.sendMin. */
export function linkReady(link: StructureLink): boolean {
  return link.cooldown === 0 && linkEnergy(link) >= CONFIG.links.sendMin;
}

/** The controller link exists and holds less than CONFIG.links.controllerLow (start-of-tick energy). */
export function controllerLinkLow(state: RoomState): boolean {
  const ctl = state.controllerLink;
  return ctl !== undefined && linkEnergy(ctl) < CONFIG.links.controllerLow;
}

/** Some source link can refill the controller link this tick. */
export function sourceLinkReady(state: RoomState): boolean {
  for (const l of state.sourceLinks.values()) if (linkReady(l)) return true;
  return false;
}

/**
 * Energy the hub link wants from storage (0 = none): the controller link is low, no source link
 * is ready to cover it, and the hub link itself holds too little to send. Start-of-tick values,
 * ignoring this tick's claims (like sinkDeficit), so it is stable for every creep this tick.
 */
export function hubLinkNeed(state: RoomState): number {
  const hub = state.hubLink;
  if (hub === undefined || state.controllerLink === undefined) return 0;
  if (!controllerLinkLow(state) || sourceLinkReady(state)) return 0;
  if (linkEnergy(hub) >= CONFIG.links.sendMin) return 0;
  // Only what the controller link can take: anything more would be hauled back into storage
  // once the controller link is topped up.
  const ctlFree = state.controllerLink.store.getFreeCapacity(RESOURCE_ENERGY);
  const want = Math.max(CONFIG.links.sendMin, ctlFree) - linkEnergy(hub);
  return Math.max(0, Math.min(want, hub.store.getFreeCapacity(RESOURCE_ENERGY)));
}

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

/** Per-room step (profiled as "links"). */
export function runLinks(room: Room): void {
  const state = getRoomState(room);
  if (state.links.length === 0) {
    statuses.delete(room.name);
    return;
  }

  const ctl = state.controllerLink;
  const hub = state.hubLink;
  const status: LinkStatus = { tick: Game.time, count: state.links.length, transferred: 0 };
  if (ctl !== undefined) status.controllerEnergy = linkEnergy(ctl);
  const prevLast = statuses.get(room.name)?.last;
  if (prevLast !== undefined) status.last = prevLast;
  statuses.set(room.name, status);

  const sent = new Set<string>();
  const filled = new Set<string>(); // at most one transfer into any one link per tick

  const send = (from: StructureLink, to: StructureLink, label: string, minAmount: number): void => {
    if (sent.has(from.id) || filled.has(to.id) || sent.has(to.id)) return;
    const amount = Math.min(linkEnergy(from), freeCapacity(state, to));
    if (amount <= 0 || amount < minAmount) return;
    if (from.transferEnergy(to, amount) !== OK) return;
    // Claims tell creeps acting later this tick: the sender's energy is spoken for, the receiver
    // is filling up.
    claimPickup(state, from.id, amount);
    claimDelivery(state, to.id, amount);
    sent.add(from.id);
    filled.add(to.id);
    status.transferred += amount;
    status.last = `${label} ${amount}`;
  };

  const sources = [...state.sourceLinks.values()].filter(linkReady).sort((a, b) => linkEnergy(b) - linkEnergy(a));

  // 1. Controller link low: one ready sender refills it — fullest source link, else the hub link.
  if (ctl !== undefined && controllerLinkLow(state)) {
    const src = sources[0];
    if (src !== undefined) send(src, ctl, "src→ctl", 1);
    else if (hub !== undefined && linkReady(hub)) send(hub, ctl, "hub→ctl", 1);
  }

  // 2. Every other ready source link empties into the hub link (haulers take it to storage).
  //    A send must be worth a cooldown: at least sendMin of room in the receiver.
  for (const src of sources) {
    if (sent.has(src.id)) continue;
    if (hub !== undefined) send(src, hub, "src→hub", CONFIG.links.sendMin);
    else if (ctl !== undefined) send(src, ctl, "src→ctl", CONFIG.links.sendMin);
  }
}

/** Latest status for the HUD (undefined when stale or the room has no links). */
export function linkStatus(roomName: string): LinkStatus | undefined {
  const s = statuses.get(roomName);
  if (s === undefined || Game.time - s.tick > 1) return undefined;
  return s;
}

// ---------------------------------------------------------------------------
// Construction provider
// ---------------------------------------------------------------------------

type LinkRole = "ctl" | "hub" | Id<Source>;

const chebyshev = (a: XY, x: number, y: number): number => Math.max(Math.abs(a.x - x), Math.abs(a.y - y));

/** Same classification (and order) as RoomState uses for built links. */
function roleAt(state: RoomState, x: number, y: number): LinkRole | undefined {
  const ctl = state.room.controller;
  if (ctl !== undefined && chebyshev(ctl.pos, x, y) <= 3) return "ctl";
  if (state.storage !== undefined && chebyshev(state.storage.pos, x, y) <= 2) return "hub";
  return state.sources.find((s) => chebyshev(s.pos, x, y) <= 2)?.id;
}

/** Roles already served by a built link or a link construction site. */
function coveredRoles(state: RoomState): Set<LinkRole> {
  const covered = new Set<LinkRole>();
  if (state.controllerLink !== undefined) covered.add("ctl");
  if (state.hubLink !== undefined) covered.add("hub");
  for (const id of state.sourceLinks.keys()) covered.add(id);
  for (const s of state.sites) {
    if (s.structureType !== STRUCTURE_LINK) continue;
    const role = roleAt(state, s.pos.x, s.pos.y);
    if (role !== undefined) covered.add(role);
  }
  return covered;
}

/**
 * Tiles a link may go on: off the room's outer ring (non-road structures can't sit next to an
 * exit), off planned container tiles, and not right next to a spawn (keeps spawn exits open).
 */
function baseOk(ctx: PlacementCtx, x: number, y: number): boolean {
  if (x < 2 || x > 47 || y < 2 || y > 47) return false;
  const plan = ctx.plan;
  if (plan.controllerContainer !== undefined && plan.controllerContainer.x === x && plan.controllerContainer.y === y) {
    return false;
  }
  for (const xy of plan.sourceContainers.values()) if (xy.x === x && xy.y === y) return false;
  return !ctx.state.spawns.some((s) => chebyshev(s.pos, x, y) <= 1);
}

/** Built container, container site, or planned container tile next to `pos` (in that order). */
function containerSpot(
  ctx: PlacementCtx,
  built: StructureContainer | undefined,
  planned: XY | undefined,
  pos: RoomPosition,
  range: number,
): XY | undefined {
  if (built !== undefined) return built.pos;
  const site = ctx.state.sites.find((s) => s.structureType === STRUCTURE_CONTAINER && s.pos.inRangeTo(pos, range));
  return site?.pos ?? planned;
}

function controllerLinkTile(ctx: PlacementCtx): XY | undefined {
  const ctl = ctx.room.controller;
  if (ctl === undefined) return undefined;
  const cc = containerSpot(ctx, ctx.state.controllerContainer, ctx.plan.controllerContainer, ctl.pos, 3);
  const ok = (x: number, y: number): boolean => baseOk(ctx, x, y);
  return (
    (cc !== undefined ? ctx.freeTileNear(ctl.pos, 2, (x, y) => ok(x, y) && chebyshev(cc, x, y) === 1) : undefined) ??
    ctx.freeTileNear(ctl.pos, 2, ok)
  );
}

function sourceLinkTile(ctx: PlacementCtx, source: Source): XY | undefined {
  const { state } = ctx;
  // Must classify as this source's link (not the controller or hub link).
  const ok = (x: number, y: number): boolean => baseOk(ctx, x, y) && roleAt(state, x, y) === source.id;
  const nearSource = (x: number, y: number): boolean => chebyshev(source.pos, x, y) <= 2;
  const offSlots = (x: number, y: number): boolean => chebyshev(source.pos, x, y) === 2; // keep harvest tiles open
  const container = containerSpot(ctx, state.sourceContainers.get(source.id), ctx.plan.sourceContainers.get(source.id), source.pos, 1);
  if (container !== undefined) {
    const pos = new RoomPosition(container.x, container.y, ctx.room.name);
    const xy =
      ctx.freeTileNear(pos, 1, (x, y) => ok(x, y) && offSlots(x, y)) ??
      ctx.freeTileNear(pos, 1, (x, y) => ok(x, y) && nearSource(x, y));
    if (xy !== undefined) return xy;
  }
  return ctx.freeTileNear(source.pos, 2, (x, y) => ok(x, y) && offSlots(x, y)) ?? ctx.freeTileNear(source.pos, 2, ok);
}

function hubLinkTile(ctx: PlacementCtx, storage: StructureStorage): XY | undefined {
  const ok = (x: number, y: number): boolean => baseOk(ctx, x, y) && roleAt(ctx.state, x, y) === "hub";
  return (
    ctx.freeTileNear(storage.pos, 1, (x, y) => ok(x, y) && isHubSlot(ctx.spawn, x, y)) ?? ctx.freeTileNear(storage.pos, 2, ok)
  );
}

/**
 * ConstructionManager provider: link sites for the current RCL. Claim every returned tile.
 * Role order: controller link → source link farthest from storage (or spawn) → hub link (with
 * storage) → remaining source links. Roles already covered by a link or link site are skipped.
 */
export function planLinkSites(ctx: PlacementCtx): Placement[] {
  if (ctx.rcl < CONFIG.links.fromRcl) return [];
  let left = ctx.missing(STRUCTURE_LINK);
  if (left <= 0) return [];

  const { state } = ctx;
  const covered = coveredRoles(state);
  const anchor = state.storage?.pos ?? ctx.spawn.pos;
  const sources = [...state.sources].sort((a, b) => anchor.getRangeTo(b) - anchor.getRangeTo(a));

  const order: Array<() => XY | undefined> = [];
  if (!covered.has("ctl")) order.push(() => controllerLinkTile(ctx));
  // "Farthest source" means the farthest overall: if it already has a link, the hub comes next
  // (an old-bot room with ctl + far-source links must get its hub link before the near source).
  const [far, ...rest] = sources;
  if (far !== undefined && !covered.has(far.id)) order.push(() => sourceLinkTile(ctx, far));
  const storage = state.storage;
  if (storage !== undefined && !covered.has("hub")) order.push(() => hubLinkTile(ctx, storage));
  for (const s of rest) if (!covered.has(s.id)) order.push(() => sourceLinkTile(ctx, s));

  const out: Placement[] = [];
  for (const pick of order) {
    if (left <= 0) break;
    const xy = pick();
    if (xy === undefined) continue;
    const tile = { x: xy.x, y: xy.y };
    out.push({ xy: tile, type: STRUCTURE_LINK });
    ctx.claim(tile);
    left--;
  }
  return out;
}
