// Shared placement helpers for ConstructionManager and the placement providers that plug into
// it (links, minerals/terminal, roads, ramparts). All positional data stays in heap as plain
// {x,y} — never in Memory.
//
// Rooms may contain structures from an older bot in arbitrary positions: providers must count
// what already exists (PlacementCtx.missing) and never assume our own layout.

import { CONFIG } from "../config";
import { roomMatrix } from "../utils/movement";
import type { RoomState } from "./roomState";

export interface XY {
  x: number;
  y: number;
}

export interface Placement {
  xy: XY;
  type: BuildableStructureConstant;
}

export const tileKey = (x: number, y: number): number => x * 50 + y;

export function isWall(terrain: RoomTerrain, x: number, y: number): boolean {
  return (terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0;
}

/** Checkerboard tile with the spawn's x+y parity (hub structures go here; the rest are lanes). */
export function isHubSlot(spawn: StructureSpawn, x: number, y: number): boolean {
  return (x + y) % 2 === (spawn.pos.x + spawn.pos.y) % 2;
}

// ---------------------------------------------------------------------------
// Static container plan (heap)
// ---------------------------------------------------------------------------

export interface RoomPlan {
  spawnId: Id<StructureSpawn>;
  sourceContainers: Map<Id<Source>, XY>;
  controllerContainer: XY | undefined;
}

const plans = new Map<string, RoomPlan>();

/** Last tile of the spawn → target path (i.e. the tile within `range` nearest the spawn). */
function pathEnd(room: Room, from: RoomPosition, to: RoomPosition, range: number): XY | undefined {
  const matrix = roomMatrix(room);
  const res = PathFinder.search(
    from,
    { pos: to, range },
    { plainCost: 2, swampCost: 10, maxRooms: 1, maxOps: CONFIG.movement.maxOps, roomCallback: () => matrix },
  );
  const end = res.incomplete ? undefined : res.path[res.path.length - 1];
  if (end !== undefined) return { x: end.x, y: end.y };

  // Spawn already within range (empty path) or unreachable: nearest open tile around the target.
  const terrain = room.getTerrain();
  let best: XY | undefined;
  let bestRange = Infinity;
  for (let dx = -range; dx <= range; dx++) {
    for (let dy = -range; dy <= range; dy++) {
      const x = to.x + dx;
      const y = to.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48 || isWall(terrain, x, y) || matrix.get(x, y) >= 255) continue;
      if (Math.max(Math.abs(dx), Math.abs(dy)) !== range) continue;
      const r = from.getRangeTo(x, y);
      if (r > 0 && r < bestRange) {
        best = { x, y };
        bestRange = r;
      }
    }
  }
  return best;
}

export function getPlan(room: Room, state: RoomState, spawn: StructureSpawn): RoomPlan {
  const cached = plans.get(room.name);
  if (cached !== undefined && cached.spawnId === spawn.id) return cached;

  const plan: RoomPlan = { spawnId: spawn.id, sourceContainers: new Map(), controllerContainer: undefined };
  for (const source of state.sources) {
    const spot = pathEnd(room, spawn.pos, source.pos, 1);
    if (spot !== undefined) plan.sourceContainers.set(source.id, spot);
  }
  const ctl = room.controller;
  if (ctl !== undefined) plan.controllerContainer = pathEnd(room, spawn.pos, ctl.pos, 2);
  plans.set(room.name, plan);
  return plan;
}

export function forgetPlan(roomName: string): void {
  plans.delete(roomName);
}

// ---------------------------------------------------------------------------
// Hub slots
// ---------------------------------------------------------------------------

/**
 * Free "hub" tiles in placement order: checkerboard (spawn's x+y parity) rings outward from
 * range 2 of the spawn, nearest first. Extensions, towers, storage (and providers that want a
 * hub tile) all take hub slots, so the odd-parity tiles always stay open as walking lanes.
 */
export function hubSlots(
  room: Room,
  state: RoomState,
  spawn: StructureSpawn,
  plan: RoomPlan,
  needed: number,
  extraBlocked?: ReadonlySet<number>,
): XY[] {
  if (needed <= 0) return [];
  const terrain = room.getTerrain();
  const blocked = new Set<number>(extraBlocked ?? []);
  const blockAround = (x: number, y: number, r: number): void => {
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) blocked.add(tileKey(x + dx, y + dy));
  };

  for (const s of room.find(FIND_STRUCTURES)) blocked.add(tileKey(s.pos.x, s.pos.y));
  for (const s of state.sites) blocked.add(tileKey(s.pos.x, s.pos.y));
  for (const s of state.sources) blockAround(s.pos.x, s.pos.y, 1);
  for (const m of room.find(FIND_MINERALS)) blockAround(m.pos.x, m.pos.y, 1);
  for (const xy of plan.sourceContainers.values()) blockAround(xy.x, xy.y, 1);
  for (const c of state.sourceContainers.values()) blockAround(c.pos.x, c.pos.y, 1);
  if (plan.controllerContainer !== undefined) blockAround(plan.controllerContainer.x, plan.controllerContainer.y, 1);
  if (room.controller !== undefined) blockAround(room.controller.pos.x, room.controller.pos.y, 3);
  blockAround(spawn.pos.x, spawn.pos.y, 1);

  const parity = (spawn.pos.x + spawn.pos.y) % 2;
  const out: XY[] = [];
  for (let r = 2; r <= 15 && out.length < needed; r++) {
    const ring: Array<XY & { d: number }> = [];
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = spawn.pos.x + dx;
        const y = spawn.pos.y + dy;
        if (x < 2 || x > 47 || y < 2 || y > 47) continue;
        if ((x + y) % 2 !== parity) continue;
        if (blocked.has(tileKey(x, y)) || isWall(terrain, x, y)) continue;
        ring.push({ x, y, d: dx * dx + dy * dy });
      }
    }
    ring.sort((a, b) => a.d - b.d);
    for (const t of ring) {
      out.push({ x: t.x, y: t.y });
      if (out.length >= needed) break;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Placement context (one per ConstructionManager run)
// ---------------------------------------------------------------------------

/**
 * Shared state for one construction run. Providers run in order; each returns placements and
 * should `claim()` every tile it returns so later providers (and its own later picks) skip it.
 * ConstructionManager creates the sites, spends `budget`, and also claims every placed tile.
 */
export class PlacementCtx {
  readonly terrain: RoomTerrain;
  readonly plan: RoomPlan;
  /** Tiles claimed by providers during this run. */
  readonly taken = new Set<number>();
  /** Tiles holding a structure or construction site at the start of this run. */
  readonly occupied = new Set<number>();
  /** Sites this run may still create (shared across providers). */
  budget: number;

  constructor(
    readonly room: Room,
    readonly state: RoomState,
    readonly spawn: StructureSpawn,
    budget: number,
  ) {
    this.budget = budget;
    this.terrain = room.getTerrain();
    this.plan = getPlan(room, state, spawn);
    for (const s of room.find(FIND_STRUCTURES)) this.occupied.add(tileKey(s.pos.x, s.pos.y));
    for (const s of state.sites) this.occupied.add(tileKey(s.pos.x, s.pos.y));
  }

  get rcl(): number {
    return this.state.rcl;
  }

  claim(xy: XY): void {
    this.taken.add(tileKey(xy.x, xy.y));
  }

  /**
   * Buildable for a non-road structure: off the exit-adjacent ring (x/y 2..47), not a wall,
   * nothing on it, not claimed.
   */
  isFree(x: number, y: number): boolean {
    if (x < 2 || x > 47 || y < 2 || y > 47) return false;
    if (isWall(this.terrain, x, y)) return false;
    const k = tileKey(x, y);
    return !this.occupied.has(k) && !this.taken.has(k);
  }

  /** Our structures of `type` built plus our sites of `type`. */
  count(type: BuildableStructureConstant): number {
    const built = this.room.find(FIND_MY_STRUCTURES, { filter: (s) => s.structureType === type }).length;
    return built + this.state.sites.filter((s) => s.structureType === type).length;
  }

  /** How many more of `type` the current RCL allows. */
  missing(type: BuildableStructureConstant): number {
    const allowed = CONTROLLER_STRUCTURES[type][this.rcl] ?? 0;
    return Math.max(0, allowed - this.count(type));
  }

  /** Next free hub slots (not claimed). */
  freeHubSlots(n: number): XY[] {
    return hubSlots(this.room, this.state, this.spawn, this.plan, n, this.taken);
  }

  /**
   * Nearest free tile within `range` of `pos` (Chebyshev; ties broken by distance to the spawn),
   * optionally restricted by `filter`. Not claimed.
   */
  freeTileNear(pos: RoomPosition, range: number, filter?: (x: number, y: number) => boolean): XY | undefined {
    let best: XY | undefined;
    let bestScore = Infinity;
    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        if (dx === 0 && dy === 0) continue;
        const x = pos.x + dx;
        const y = pos.y + dy;
        if (!this.isFree(x, y) || (filter !== undefined && !filter(x, y))) continue;
        const score = Math.max(Math.abs(dx), Math.abs(dy)) * 100 + this.spawn.pos.getRangeTo(x, y);
        if (score < bestScore) {
          best = { x, y };
          bestScore = score;
        }
      }
    }
    return best;
  }
}
