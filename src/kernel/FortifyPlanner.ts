// Exit fortifications (Phase 7): walls on the exit line, rampart gates where our creeps walk.
//
// The exit line is every non-terrain-wall tile whose Chebyshev distance (max(|dx|,|dy|)) to the
// nearest exit tile (edge tile, x/y ∈ {0,49}, that isn't a terrain wall) is exactly 2. One creep
// step (8-way) changes that distance by at most 1, so any walk from an exit (distance 0) into the
// room (distance ≥ 3) has to stand on a distance-2 tile: sealing those seals the room, diagonals
// included. The line contains x/y = 1 or 48 tiles at the ends of an exit run (the diagonal end
// caps); being 2 from every exit tile they are never next to one, so the engine's "no structure
// beside an exit" rule accepts them (that's why this provider doesn't use ctx.isFree's 2..47).
//
// Gates (our ramparts: walkable for us, a wall for everyone else) go on line tiles that
//   - hold a road or container, lie on RoadPlanner's road plan, or are within 1 of a source,
//     mineral or controller;
//   - plus one per connected line segment without a gate, on a tile touching both an outside
//     pocket and the inside (next to a road if possible, else nearest the room centre);
//   - plus whatever keeps every outside pocket (8-connected group of non-wall tiles at distance
//     ≤ 1, i.e. exit tiles and the tiles beside them) reachable from the anchor: a Dijkstra from
//     the anchor where each new gate costs GATE_COST gates the cheapest path to any pocket our
//     gates don't reach yet (terrain can split the band beside the exits, or make a pocket
//     reachable only through another one).
// All other line tiles get constructed walls. Tiles holding other structures (obstacles already)
// or a source/mineral/controller are skipped; existing walls and ramparts are kept.
//
// Placement (ConstructionManager "fortify" provider, last): RCL ≥ fortifyFromRcl, fortifyExits
// on, storage ≥ fortifyMinStorage; at most fortifyMaxSites open wall/rampart sites on the line,
// within ctx.budget; gates first, nearest the anchor (storage, else spawn) first, and no wall at
// all while any planned gate isn't at least a construction site (sites are walkable), so the
// line never shuts us in or out mid-build.
//
// Heap only: line geometry per room (terrain only, cached until a global reset), gate decisions
// recomputed when the room's structure count (or anchor) changes. Nothing goes into Memory.

import { CONFIG } from "../config";
import { isWall, type Placement, type PlacementCtx, tileKey } from "./layout";
import { roadPlan } from "./RoadPlanner";
import { storageEnergy } from "./roomState";

/** Distance class for tiles 3 or more from every exit. */
const FAR = 3;
/** Dijkstra cost of turning a line tile into a new gate (beats any detour: paths are < 2500). */
const GATE_COST = 10_000;

const keyX = (k: number): number => Math.floor(k / 50);
const keyY = (k: number): number => k % 50;

const NEIGHBOURS: ReadonlyArray<readonly [number, number]> = [
  [-1, -1],
  [-1, 0],
  [-1, 1],
  [0, -1],
  [0, 1],
  [1, -1],
  [1, 0],
  [1, 1],
];

function forNeighbours(k: number, fn: (n: number) => void): void {
  const x = keyX(k);
  const y = keyY(k);
  for (const [dx, dy] of NEIGHBOURS) {
    const nx = x + dx;
    const ny = y + dy;
    if (nx >= 0 && nx <= 49 && ny >= 0 && ny <= 49) fn(tileKey(nx, ny));
  }
}

/** 8-connected components of `tiles`: per tile its group id (-1 = not in `tiles`), and the groups. */
function label(tiles: ReadonlySet<number>): { of: Int16Array; groups: number[][] } {
  const of = new Int16Array(2500).fill(-1);
  const groups: number[][] = [];
  for (const start of tiles) {
    if ((of[start] ?? -1) >= 0) continue;
    const id = groups.length;
    const group: number[] = [];
    of[start] = id;
    const stack: number[] = [start];
    for (let k = stack.pop(); k !== undefined; k = stack.pop()) {
      group.push(k);
      forNeighbours(k, (n) => {
        if (!tiles.has(n) || (of[n] ?? -1) >= 0) return;
        of[n] = id;
        stack.push(n);
      });
    }
    groups.push(group);
  }
  return { of, groups };
}

// ---------------------------------------------------------------------------
// Exit line geometry (terrain only, heap)
// ---------------------------------------------------------------------------

interface ExitLine {
  /** Per tile (tileKey): min(FAR, Chebyshev distance to the nearest exit tile). */
  dist: Uint8Array;
  /** Line tiles: distance exactly 2, not a terrain wall. */
  keys: Set<number>;
  /** Connected line segments. */
  segments: number[][];
  /** Outside pockets: 8-connected groups of non-wall tiles at distance ≤ 1. */
  pockets: number[][];
  /** Line tiles touching an outside pocket / a non-wall tile at distance ≥ 3 (the inside). */
  touchesOutside: Set<number>;
  touchesInside: Set<number>;
}

const lines = new Map<string, ExitLine>();

function buildLine(terrain: RoomTerrain): ExitLine {
  const dist = new Uint8Array(2500).fill(FAR);
  const markExit = (ex: number, ey: number): void => {
    if (isWall(terrain, ex, ey)) return;
    for (let dx = -2; dx <= 2; dx++) {
      for (let dy = -2; dy <= 2; dy++) {
        const x = ex + dx;
        const y = ey + dy;
        if (x < 0 || x > 49 || y < 0 || y > 49) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const k = tileKey(x, y);
        if (d < (dist[k] ?? FAR)) dist[k] = d;
      }
    }
  };
  for (let i = 0; i < 50; i++) {
    markExit(i, 0);
    markExit(i, 49);
    markExit(0, i);
    markExit(49, i);
  }

  const keys = new Set<number>();
  const outside = new Set<number>();
  for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
      if (isWall(terrain, x, y)) continue;
      const k = tileKey(x, y);
      const d = dist[k] ?? FAR;
      if (d === 2) keys.add(k);
      else if (d <= 1) outside.add(k);
    }
  }

  const touchesOutside = new Set<number>();
  const touchesInside = new Set<number>();
  for (const k of keys) {
    forNeighbours(k, (n) => {
      if (outside.has(n)) touchesOutside.add(k);
      else if ((dist[n] ?? FAR) >= FAR && !isWall(terrain, keyX(n), keyY(n))) touchesInside.add(k);
    });
  }
  return {
    dist,
    keys,
    segments: label(keys).groups,
    pockets: label(outside).groups,
    touchesOutside,
    touchesInside,
  };
}

/** The room's exit line (terrain only), built on first use and cached until a global reset. */
function exitLine(roomName: string): ExitLine {
  let line = lines.get(roomName);
  if (line === undefined) {
    line = buildLine(Game.map.getRoomTerrain(roomName));
    lines.set(roomName, line);
  }
  return line;
}

/** True for a wall or rampart that belongs to the room's exit line (repaired to exitFortifyTargets). */
export function isExitFortification(s: Structure): boolean {
  if (s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART) return false;
  return exitLine(s.pos.roomName).keys.has(tileKey(s.pos.x, s.pos.y));
}

// ---------------------------------------------------------------------------
// Gate plan (heap, per structure count)
// ---------------------------------------------------------------------------

interface Todo {
  k: number;
  gate: boolean;
}

interface GatePlan {
  structures: number;
  /** Construction sites in the room when planned (a site placed/finished invalidates the plan too). */
  sites: number;
  anchorId: string;
  /** Line tiles without a wall, rampart or obstacle yet: gates first, nearest the anchor first. */
  todo: Todo[];
}

const gatePlans = new Map<string, GatePlan>();

/** Minimal binary min-heap of tile keys by cost (lazy deletion: stale entries are skipped). */
class TileHeap {
  private readonly costs: number[] = [];
  private readonly tiles: number[] = [];

  get size(): number {
    return this.tiles.length;
  }

  push(cost: number, tile: number): void {
    let i = this.tiles.length;
    this.costs.push(cost);
    this.tiles.push(tile);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if ((this.costs[p] as number) <= cost) break;
      this.swap(i, p);
      i = p;
    }
  }

  /** Pops the cheapest entry as [cost, tile]. */
  pop(): [number, number] | undefined {
    const n = this.tiles.length;
    if (n === 0) return undefined;
    const top: [number, number] = [this.costs[0] as number, this.tiles[0] as number];
    this.swap(0, n - 1);
    this.costs.pop();
    this.tiles.pop();
    let i = 0;
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < n - 1 && (this.costs[l] as number) < (this.costs[m] as number)) m = l;
      if (r < n - 1 && (this.costs[r] as number) < (this.costs[m] as number)) m = r;
      if (m === i) break;
      this.swap(i, m);
      i = m;
    }
    return top;
  }

  private swap(a: number, b: number): void {
    const c = this.costs[a] as number;
    this.costs[a] = this.costs[b] as number;
    this.costs[b] = c;
    const t = this.tiles[a] as number;
    this.tiles[a] = this.tiles[b] as number;
    this.tiles[b] = t;
  }
}

/** Dijkstra from `start` over the room; `cost(n)` = cost of stepping onto n (Infinity = never). */
function cheapest(start: number, cost: (n: number) => number): { dist: Float64Array; prev: Int16Array } {
  const dist = new Float64Array(2500).fill(Infinity);
  const prev = new Int16Array(2500).fill(-1);
  dist[start] = 0;
  const heap = new TileHeap();
  heap.push(0, start);
  while (heap.size > 0) {
    const top = heap.pop();
    if (top === undefined) break;
    const [d, k] = top;
    if (d > (dist[k] ?? Infinity)) continue;
    forNeighbours(k, (n) => {
      const c = cost(n);
      if (c === Infinity) return;
      const nd = d + c;
      if (nd < (dist[n] ?? Infinity)) {
        dist[n] = nd;
        prev[n] = k;
        heap.push(nd, n);
      }
    });
  }
  return { dist, prev };
}

function buildGatePlan(ctx: PlacementCtx, line: ExitLine, anchor: RoomPosition, anchorId: string): GatePlan {
  const { room, state, terrain } = ctx;
  /** Road or container (built or site) anywhere in the room. */
  const roads = new Set<number>();
  /** Line tiles with a constructed wall (or wall site): done, and never a gate. */
  const walled = new Set<number>();
  /** Line tiles with our rampart (or rampart site): an existing gate. */
  const ramparts = new Set<number>();
  /** Line tiles with any other structure or a natural obstacle: skipped. */
  const blocked = new Set<number>();

  for (const s of room.find(FIND_STRUCTURES)) {
    const k = tileKey(s.pos.x, s.pos.y);
    if (s.structureType === STRUCTURE_ROAD || s.structureType === STRUCTURE_CONTAINER) {
      roads.add(k);
      continue;
    }
    if (!line.keys.has(k)) continue;
    if (s.structureType === STRUCTURE_RAMPART) {
      if (s.my) ramparts.add(k);
      else blocked.add(k);
    } else if (s.structureType === STRUCTURE_WALL) {
      walled.add(k);
    } else {
      blocked.add(k);
    }
  }
  for (const site of state.sites) {
    const k = tileKey(site.pos.x, site.pos.y);
    const type = site.structureType;
    if (type === STRUCTURE_ROAD || type === STRUCTURE_CONTAINER) roads.add(k);
    else if (!line.keys.has(k)) continue;
    else if (type === STRUCTURE_RAMPART) ramparts.add(k);
    else if (type === STRUCTURE_WALL) walled.add(k);
    else blocked.add(k); // a future obstacle
  }

  // Sources, mineral, controller: obstacles; the harvest / upgrade spots next to them stay walkable.
  const natural = new Set<number>();
  const nearObject = new Set<number>();
  const objects: RoomPosition[] = state.sources.map((s) => s.pos);
  if (state.mineral !== undefined) objects.push(state.mineral.pos);
  if (room.controller !== undefined) objects.push(room.controller.pos);
  for (const p of objects) {
    const own = tileKey(p.x, p.y);
    natural.add(own);
    if (line.keys.has(own)) blocked.add(own);
    forNeighbours(own, (n) => {
      if (line.keys.has(n)) nearObject.add(n);
    });
  }

  const planned = new Set<number>();
  for (const xy of roadPlan(ctx)) planned.add(tileKey(xy.x, xy.y));

  const usable = (k: number): boolean => !blocked.has(k) && !walled.has(k);
  const gates = new Set<number>();
  for (const k of line.keys) {
    if (!usable(k)) continue;
    if (ramparts.has(k) || roads.has(k) || planned.has(k) || nearObject.has(k)) gates.add(k);
  }

  // Preference among candidate gate tiles: next to a road, then nearest the room centre.
  const penalty = (k: number): number => {
    let road = roads.has(k);
    forNeighbours(k, (n) => {
      if (roads.has(n)) road = true;
    });
    return (road ? 0 : 50) + Math.max(Math.abs(keyX(k) - 25), Math.abs(keyY(k) - 25));
  };

  // One gate per segment that has none (and can have a crossing tile at all).
  for (const seg of line.segments) {
    if (seg.some((k) => gates.has(k))) continue;
    let best: number | undefined;
    let bestScore = Infinity;
    for (const k of seg) {
      if (!usable(k) || !line.touchesOutside.has(k) || !line.touchesInside.has(k)) continue;
      const score = penalty(k);
      if (score < bestScore) {
        best = k;
        bestScore = score;
      }
    }
    if (best !== undefined) gates.add(best);
  }

  // Every outside pocket reachable from the anchor: gate the cheapest path to each one our gates
  // don't reach yet (by terrain; interior structures are ignored), nearest pocket first.
  const start = tileKey(anchor.x, anchor.y);
  const stepCost = (n: number): number => {
    if (isWall(terrain, keyX(n), keyY(n)) || natural.has(n)) return Infinity;
    if (!line.keys.has(n) || gates.has(n)) return 1;
    return usable(n) ? 1 + GATE_COST + penalty(n) : Infinity;
  };
  for (let pass = 0; pass < line.pockets.length; pass++) {
    const { dist, prev } = cheapest(start, stepCost);
    let target = -1;
    let targetCost = Infinity;
    for (const pocket of line.pockets) {
      let pocketCost = Infinity;
      let pocketTile = -1;
      for (const k of pocket) {
        const d = dist[k] ?? Infinity;
        if (d < pocketCost) {
          pocketCost = d;
          pocketTile = k;
        }
      }
      // Reached through existing gates (< GATE_COST), or not at all by terrain (Infinity): skip.
      if (pocketCost >= GATE_COST && pocketCost < targetCost) {
        target = pocketTile;
        targetCost = pocketCost;
      }
    }
    if (target < 0) break;
    for (let k = target; k >= 0 && k !== start; k = prev[k] ?? -1) {
      if (line.keys.has(k) && usable(k)) gates.add(k);
    }
  }

  const todo: Todo[] = [];
  for (const k of line.keys) {
    if (!usable(k) || ramparts.has(k)) continue;
    todo.push({ k, gate: gates.has(k) });
  }
  const range = (k: number): number => Math.max(Math.abs(keyX(k) - anchor.x), Math.abs(keyY(k) - anchor.y));
  todo.sort((a, b) => {
    if (a.gate !== b.gate) return a.gate ? -1 : 1;
    return range(a.k) - range(b.k) || a.k - b.k;
  });
  return { structures: state.structureCount, sites: state.sites.length, anchorId, todo };
}

function gatePlan(ctx: PlacementCtx, line: ExitLine): GatePlan {
  const storage = ctx.state.storage !== undefined && ctx.state.storage.my ? ctx.state.storage : undefined;
  const anchor = storage ?? ctx.spawn;
  const cached = gatePlans.get(ctx.room.name);
  if (
    cached !== undefined &&
    cached.structures === ctx.state.structureCount &&
    cached.sites === ctx.state.sites.length &&
    cached.anchorId === anchor.id
  ) {
    return cached;
  }
  const plan = buildGatePlan(ctx, line, anchor.pos, anchor.id);
  gatePlans.set(ctx.room.name, plan);
  return plan;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

/** ConstructionManager provider (runs last): exit walls and gates. Claim every returned tile. */
export function planExitFortifications(ctx: PlacementCtx): Placement[] {
  const cfg = CONFIG.defense;
  const { state } = ctx;
  if (!cfg.fortifyExits || ctx.rcl < cfg.fortifyFromRcl) return [];
  if (storageEnergy(state) < cfg.fortifyMinStorage) return [];
  const line = exitLine(ctx.room.name);
  if (line.keys.size === 0) return [];

  // Our sites (one per tile); wall/rampart sites on the line count toward the cap.
  const siteTiles = new Set<number>();
  let open = 0;
  for (const s of state.sites) {
    const k = tileKey(s.pos.x, s.pos.y);
    siteTiles.add(k);
    if (line.keys.has(k) && (s.structureType === STRUCTURE_WALL || s.structureType === STRUCTURE_RAMPART)) open++;
  }
  const allowed = Math.min(cfg.fortifyMaxSites - open, ctx.budget);
  if (allowed <= 0) return [];

  const plan = gatePlan(ctx, line);
  // No walls while a planned gate isn't even a site yet (any site is walkable; a gate placed this
  // run only becomes visible next run).
  const gatesPending = plan.todo.some((t) => t.gate && !siteTiles.has(t.k));

  const out: Placement[] = [];
  for (const t of plan.todo) {
    if (out.length >= allowed) break;
    if (siteTiles.has(t.k) || ctx.taken.has(t.k)) continue;
    if (!t.gate && gatesPending) break; // todo is sorted gates first: nothing more this run
    const xy = { x: keyX(t.k), y: keyY(t.k) };
    out.push({ xy, type: t.gate ? STRUCTURE_RAMPART : STRUCTURE_WALL });
    ctx.claim(xy);
  }
  return out;
}
