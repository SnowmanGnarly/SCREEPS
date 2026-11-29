// Road planner: PathFinder routes from the room's anchor (storage, else the first spawn) to each
// source, the controller and — once an extractor exists — the mineral, merged into one ordered
// list of road tiles. Heap only (module-level Map): nothing positional ever reaches Memory, and
// a global reset just re-plans on the next construction run.
//
// The plan is reused until it is CONFIG.roads.replanTicks old, the anchor changes, or the room's
// non-road structures / non-road construction sites change. Finishing a road never forces a
// re-plan. Roads left by an older bot are reused: they cost 1 in the planning matrix, so routes
// snap onto them, and placement skips every tile that already holds something.

import { CONFIG } from "../config";
import { isHubSlot, isWall, type PlacementCtx, tileKey, type XY } from "./layout";

interface RoadPlan {
  builtAt: number;
  /** Tiles on a core route (sources, controller): hauler traffic, built first and on a low reserve. */
  core: Set<number>;
  anchorId: string;
  /** Non-road structures in the room when planned. */
  structures: number;
  /** Our non-road construction sites when planned. */
  sites: number;
  /** Planned road tiles, nearest the anchor (by path step) first. */
  tiles: XY[];
}

interface RoadTarget {
  pos: RoomPosition;
  range: number;
  /** Core route: haulers walk it all day (sources, controller). The mineral route isn't. */
  core: boolean;
}

const plans = new Map<string, RoadPlan>();
const OBSTACLES = new Set<string>(OBSTACLE_OBJECT_TYPES);
/** Extra cost on free hub slots so roads take the odd-parity walking lanes. */
const HUB_SLOT_PENALTY = 3;
/** Matches the outermost ring hubSlots() ever fills. */
const HUB_RANGE = 15;

const keyXY = (k: number): XY => ({ x: Math.floor(k / 50), y: k % 50 });

function myStorage(ctx: PlacementCtx): StructureStorage | undefined {
  const s = ctx.state.storage;
  return s !== undefined && s.my ? s : undefined;
}

/** Sources first (most traffic), then the controller, then the mineral (extractor built). */
function roadTargets(ctx: PlacementCtx): RoadTarget[] {
  const { room, state, plan } = ctx;
  const out: RoadTarget[] = [];

  for (const source of state.sources) {
    const built = state.sourceContainers.get(source.id);
    const planned = plan.sourceContainers.get(source.id);
    if (built !== undefined) out.push({ pos: built.pos, range: 1, core: true });
    else if (planned !== undefined) out.push({ pos: new RoomPosition(planned.x, planned.y, room.name), range: 1, core: true });
    else out.push({ pos: source.pos, range: 1, core: true });
  }

  const ctl = room.controller;
  if (state.controllerContainer !== undefined) out.push({ pos: state.controllerContainer.pos, range: 1, core: true });
  else if (ctl !== undefined) out.push({ pos: ctl.pos, range: 3, core: true });

  const mineral = state.mineral;
  if (state.extractor !== undefined && mineral !== undefined) {
    const container = state.containers.find((c) => c.pos.isNearTo(mineral));
    out.push({ pos: container?.pos ?? mineral.pos, range: 1, core: false });
  }
  return out;
}

/**
 * Planning matrix: roads (and road sites) 1, obstacles 255, room edges 255, free hub slots get a
 * penalty. Terrain (plain 2 / swamp 10) applies everywhere else.
 */
function planningMatrix(ctx: PlacementCtx): CostMatrix {
  const { room, state, spawn, terrain, plan } = ctx;
  const m = new PathFinder.CostMatrix();

  // Exit tiles: never route along the room border (creeps there get bounced out of the room).
  for (let i = 0; i < 50; i++) {
    m.set(i, 0, 255);
    m.set(i, 49, 255);
    m.set(0, i, 255);
    m.set(49, i, 255);
  }

  for (const s of room.find(FIND_STRUCTURES)) {
    const { x, y } = s.pos;
    if (s.structureType === STRUCTURE_ROAD) {
      if (m.get(x, y) === 0) m.set(x, y, 1);
    } else if (s.structureType === STRUCTURE_RAMPART) {
      if (!s.my && !s.isPublic) m.set(x, y, 255);
    } else if (OBSTACLES.has(s.structureType)) {
      m.set(x, y, 255);
    }
  }
  for (const site of state.sites) {
    const { x, y } = site.pos;
    if (site.structureType === STRUCTURE_ROAD) {
      if (m.get(x, y) === 0) m.set(x, y, 1);
    } else if (OBSTACLES.has(site.structureType)) {
      m.set(x, y, 255);
    }
  }

  // Natural obstacles (not structures, so absent from the loops above).
  for (const s of state.sources) m.set(s.pos.x, s.pos.y, 255);
  if (state.mineral !== undefined) m.set(state.mineral.pos.x, state.mineral.pos.y, 255);
  if (room.controller !== undefined) m.set(room.controller.pos.x, room.controller.pos.y, 255);

  // Tiles other providers claimed this run (sites not visible until next tick). Planned
  // container spots stay walkable; everything else claimed is treated as a future obstacle.
  const containerSpots = new Set<number>();
  for (const xy of plan.sourceContainers.values()) containerSpots.add(tileKey(xy.x, xy.y));
  if (plan.controllerContainer !== undefined) containerSpots.add(tileKey(plan.controllerContainer.x, plan.controllerContainer.y));
  for (const k of ctx.taken) {
    if (containerSpots.has(k)) continue;
    const { x, y } = keyXY(k);
    m.set(x, y, 255);
  }

  // Free hub slots cost extra, mirroring the zones hubSlots() never fills.
  const noHub = new Set<number>();
  const blockAround = (x: number, y: number, r: number): void => {
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) noHub.add(tileKey(x + dx, y + dy));
  };
  for (const s of state.sources) blockAround(s.pos.x, s.pos.y, 1);
  if (state.mineral !== undefined) blockAround(state.mineral.pos.x, state.mineral.pos.y, 1);
  for (const xy of plan.sourceContainers.values()) blockAround(xy.x, xy.y, 1);
  for (const c of state.sourceContainers.values()) blockAround(c.pos.x, c.pos.y, 1);
  if (plan.controllerContainer !== undefined) blockAround(plan.controllerContainer.x, plan.controllerContainer.y, 1);
  if (room.controller !== undefined) blockAround(room.controller.pos.x, room.controller.pos.y, 3);

  const sx = spawn.pos.x;
  const sy = spawn.pos.y;
  for (let x = Math.max(2, sx - HUB_RANGE); x <= Math.min(47, sx + HUB_RANGE); x++) {
    for (let y = Math.max(2, sy - HUB_RANGE); y <= Math.min(47, sy + HUB_RANGE); y++) {
      if (Math.max(Math.abs(x - sx), Math.abs(y - sy)) < 2) continue;
      if (!isHubSlot(spawn, x, y) || m.get(x, y) !== 0) continue;
      const k = tileKey(x, y);
      if (ctx.occupied.has(k) || noHub.has(k) || isWall(terrain, x, y)) continue;
      const base = (terrain.get(x, y) & TERRAIN_MASK_SWAMP) !== 0 ? 10 : 2;
      m.set(x, y, base + HUB_SLOT_PENALTY);
    }
  }
  return m;
}

function buildPlan(ctx: PlacementCtx, anchor: RoomPosition, anchorId: string, structures: number, sites: number): RoadPlan {
  const roomName = ctx.room.name;
  const matrix = planningMatrix(ctx);
  /** Tile key → lowest path step at which any route reaches it. */
  const step = new Map<number, number>();
  const core = new Set<number>();

  for (const target of roadTargets(ctx)) {
    const res = PathFinder.search(
      anchor,
      { pos: target.pos, range: target.range },
      {
        plainCost: 2,
        swampCost: 10,
        maxRooms: 1,
        maxOps: CONFIG.movement.maxOps,
        roomCallback: (name) => (name === roomName ? matrix : false),
      },
    );
    if (res.incomplete) continue; // unreachable: no road to nowhere
    res.path.forEach((p, i) => {
      if (p.roomName !== roomName) return;
      const k = tileKey(p.x, p.y);
      const prev = step.get(k);
      if (prev === undefined || i < prev) step.set(k, i);
      if (target.core) core.add(k);
      matrix.set(p.x, p.y, 1); // later routes merge onto this one
    });
  }

  // Core routes first (nearest the anchor first within each group).
  const tiles = [...step.entries()]
    .sort((a, b) => Number(core.has(b[0])) - Number(core.has(a[0])) || a[1] - b[1] || a[0] - b[0])
    .map(([k]) => keyXY(k));
  return { builtAt: Game.time, core, anchorId, structures, sites, tiles };
}

/**
 * True for a tile on one of the room's core road routes (sources, controller) in the cached plan.
 * False when no plan is cached yet (after a global reset, until the next construction run).
 */
export function isCoreRoadTile(roomName: string, x: number, y: number): boolean {
  return plans.get(roomName)?.core.has(tileKey(x, y)) ?? false;
}

/** Cached road tiles for the room (core routes first, nearest the anchor first), re-planned when stale. */
export function roadPlan(ctx: PlacementCtx): readonly XY[] {
  const { room, state, spawn } = ctx;
  const storage = myStorage(ctx);
  const anchor = storage?.pos ?? spawn.pos;
  const anchorId = storage?.id ?? spawn.id;
  const structures = state.structureCount - state.roadCount;
  const sites = state.sites.filter((s) => s.structureType !== STRUCTURE_ROAD).length;

  const cached = plans.get(room.name);
  if (
    cached !== undefined &&
    cached.anchorId === anchorId &&
    cached.structures === structures &&
    cached.sites === sites &&
    Game.time - cached.builtAt < CONFIG.roads.replanTicks
  ) {
    return cached.tiles;
  }

  const plan = buildPlan(ctx, anchor, anchorId, structures, sites);
  plans.set(room.name, plan);
  for (const [name, p] of plans) {
    if (Game.time - p.builtAt > CONFIG.roads.replanTicks * 2) plans.delete(name); // rooms we lost
  }
  return plan.tiles;
}
