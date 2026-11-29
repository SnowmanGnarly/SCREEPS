// Movement wrapper: PathFinder + moveByPath with paths cached in heap, keyed by creep name.
// Never uses creep.moveTo's default caching, which writes serialized paths into creep Memory.
//
// Repaths when the destination changes, the creep falls off its path, or it has been stuck
// (no fatigue, didn't move) for CONFIG.movement.stuckTicks — then other creeps are avoided too.

import { CONFIG } from "../config";
import { blocksTravel } from "../kernel/IntelManager";
import { getRoomState } from "../kernel/roomState";
import { isHighway } from "./roomName";

interface TravelState {
  dest: string;
  path: RoomPosition[];
  lastX: number;
  lastY: number;
  lastRoom: string;
  lastTick: number;
  stuck: number;
}

interface MatrixEntry {
  matrix: CostMatrix;
  builtAt: number;
  structures: number;
  sites: number;
}

const travel = new Map<string, TravelState>();
const matrices = new Map<string, MatrixEntry>();
const OBSTACLES = new Set<string>(OBSTACLE_OBJECT_TYPES);
let emptyMatrix: CostMatrix | undefined;
let lastSweep = 0;

function buildMatrix(room: Room): CostMatrix {
  const m = new PathFinder.CostMatrix();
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
  // Don't route through (or park on) our own obstacle-type construction sites.
  for (const site of room.find(FIND_MY_CONSTRUCTION_SITES)) {
    if (OBSTACLES.has(site.structureType)) m.set(site.pos.x, site.pos.y, 255);
  }
  return m;
}

/** Heap-cached base matrix for a visible room; rebuilt on TTL or when structures/sites change. */
export function roomMatrix(room: Room): CostMatrix {
  const state = getRoomState(room);
  const entry = matrices.get(room.name);
  if (
    entry !== undefined &&
    Game.time - entry.builtAt < CONFIG.movement.matrixTtl &&
    entry.structures === state.structureCount &&
    entry.sites === state.sites.length
  ) {
    return entry.matrix;
  }
  const matrix = buildMatrix(room);
  matrices.set(room.name, {
    matrix,
    builtAt: Game.time,
    structures: state.structureCount,
    sites: state.sites.length,
  });
  return matrix;
}

function matrixFor(roomName: string, avoidCreeps: boolean): CostMatrix {
  const room = Game.rooms[roomName];
  if (room === undefined) return (emptyMatrix ??= new PathFinder.CostMatrix());
  const base = roomMatrix(room);
  if (!avoidCreeps) return base;
  const m = base.clone();
  for (const c of room.find(FIND_CREEPS)) m.set(c.pos.x, c.pos.y, 255);
  for (const c of room.find(FIND_POWER_CREEPS)) m.set(c.pos.x, c.pos.y, 255);
  return m;
}

const ROUTE_TTL = 200;
const routes = new Map<string, { tick: number; rooms: Set<string> | null }>();

/**
 * Rooms a cross-room trip may pass through (Game.map.findRoute, cached in heap). Avoided rooms
 * (hostiles, invader cores, other players' rooms, source-keeper rooms) are impassable except as
 * origin or destination; highways are preferred. null = no route.
 */
function routeRooms(from: string, to: string): Set<string> | null {
  const key = `${from}>${to}`;
  const cached = routes.get(key);
  if (cached !== undefined && Game.time - cached.tick < ROUTE_TTL) return cached.rooms;
  const route = Game.map.findRoute(from, to, {
    routeCallback: (roomName) => {
      if (roomName === to || roomName === from) return 1;
      if (blocksTravel(roomName)) return Infinity;
      return isHighway(roomName) ? 1 : 1.5;
    },
  });
  const rooms = route === ERR_NO_PATH ? null : new Set<string>([from, ...route.map((r) => r.room)]);
  routes.set(key, { tick: Game.time, rooms });
  return rooms;
}

function search(
  from: RoomPosition,
  to: RoomPosition,
  range: number,
  avoidCreeps: boolean,
  allowed: Set<string> | null,
): PathFinderPath {
  const rooms = allowed?.size ?? 4;
  return PathFinder.search(
    from,
    { pos: to, range },
    {
      plainCost: 2,
      swampCost: 10,
      maxOps: Math.min(20_000, CONFIG.movement.maxOps * rooms),
      maxRooms: allowed !== null ? allowed.size + 1 : 16,
      roomCallback: (roomName) => {
        if (allowed !== null) {
          if (!allowed.has(roomName)) return false;
        } else if (roomName !== from.roomName && roomName !== to.roomName && blocksTravel(roomName)) {
          return false;
        }
        return matrixFor(roomName, avoidCreeps);
      },
    },
  );
}

function findPath(from: RoomPosition, to: RoomPosition, range: number, avoidCreeps: boolean): PathFinderPath {
  if (from.roomName === to.roomName) {
    return PathFinder.search(
      from,
      { pos: to, range },
      {
        plainCost: 2,
        swampCost: 10,
        maxOps: CONFIG.movement.maxOps,
        maxRooms: 1,
        roomCallback: (roomName) => matrixFor(roomName, avoidCreeps),
      },
    );
  }
  const allowed = routeRooms(from.roomName, to.roomName);
  const result = search(from, to, range, avoidCreeps, allowed);
  // The route can be too tight (a path clipping a neighbouring room's corner): retry wider.
  if (result.incomplete && allowed !== null) return search(from, to, range, avoidCreeps, null);
  return result;
}

/** Path between two positions using the same rules as travelTo (planning, not movement). */
export function planPath(from: RoomPosition, to: RoomPosition, range = 1): RoomPosition[] {
  return findPath(from, to, range, false).path;
}

/** Routes for travel estimates must actually reach the requested range. */
export function completePath(from: RoomPosition, to: RoomPosition, range = 1): RoomPosition[] | undefined {
  const result = findPath(from, to, range, false);
  return result.incomplete ? undefined : result.path;
}

function sweep(): void {
  if (Game.time - lastSweep < 500) return;
  lastSweep = Game.time;
  for (const name of travel.keys()) if (!(name in Game.creeps)) travel.delete(name);
  for (const [key, r] of routes) if (Game.time - r.tick >= ROUTE_TTL) routes.delete(key);
  for (const [key, until] of blocked) if (until <= Game.time) blocked.delete(key);
  for (const [key, until] of unreachableDest) if (until <= Game.time) unreachableDest.delete(key);
  for (const [roomName, entry] of matrices) {
    if (Game.time - entry.builtAt > CONFIG.movement.matrixTtl * 5) matrices.delete(roomName);
  }
}

/** Drop a creep's cached path (dead creep, or a forced repath). */
export function forgetTravel(name: string): void {
  travel.delete(name);
}

export type TravelTarget = RoomPosition | { pos: RoomPosition };

/**
 * creep|destination → tick until which travelTo won't search again: the destination turned out
 * unreachable from where the creep stands (e.g. an extension walled in by other structures in an
 * old-bot layout). Without this a creep would repeat a failing PathFinder search every tick.
 */
const blocked = new Map<string, number>();

const destKey = (pos: RoomPosition, range: number): string => `${pos.roomName}:${pos.x}:${pos.y}:${range}`;
const blockKey = (creepName: string, dest: string): string => `${creepName}|${dest}`;

/** True while `target` is in its unreachable back-off for this creep (roles pick something else). */
export function travelBlocked(creep: Creep, target: TravelTarget, range = 1): boolean {
  const pos = target instanceof RoomPosition ? target : target.pos;
  const until = blocked.get(blockKey(creep.name, destKey(pos, range)));
  return until !== undefined && until > Game.time;
}

/**
 * Destinations some creep found walled in by structures/terrain (not just by other creeps),
 * shared by all creeps for CONFIG.movement.unreachableBackoff ticks — e.g. so haulers stop
 * counting an unreachable extension as energy the room needs.
 */
const unreachableDest = new Map<string, number>();

export function destUnreachable(target: TravelTarget, range = 1): boolean {
  const pos = target instanceof RoomPosition ? target : target.pos;
  const until = unreachableDest.get(destKey(pos, range));
  return until !== undefined && until > Game.time;
}

/**
 * Move toward `target` until within `range`. Returns OK when already in range (and does
 * nothing), ERR_NO_PATH while the target is unreachable (backing off for
 * CONFIG.movement.blockedBackoff ticks), otherwise the result of the move.
 */
export function travelTo(creep: Creep, target: TravelTarget, range = 1): ScreepsReturnCode {
  sweep();
  const pos = target instanceof RoomPosition ? target : target.pos;
  if (creep.pos.roomName === pos.roomName && creep.pos.getRangeTo(pos) <= range) return OK;
  if (creep.fatigue > 0) return ERR_TIRED;

  const dest = destKey(pos, range);
  const bk = blockKey(creep.name, dest);
  const until = blocked.get(bk);
  if (until !== undefined) {
    if (until > Game.time) return ERR_NO_PATH;
    blocked.delete(bk);
  }
  /** `byCreeps`: the failed search treated creeps as obstacles, so the blockage is likely transient. */
  const giveUp = (byCreeps: boolean): ScreepsReturnCode => {
    const backoff = byCreeps ? CONFIG.movement.blockedBackoff : CONFIG.movement.unreachableBackoff;
    blocked.set(bk, Game.time + backoff);
    if (!byCreeps) unreachableDest.set(dest, Game.time + backoff);
    travel.delete(creep.name);
    return ERR_NO_PATH;
  };

  let st = travel.get(creep.name);

  if (st !== undefined) {
    const consecutive = st.lastTick === Game.time - 1;
    const samePos = st.lastX === creep.pos.x && st.lastY === creep.pos.y && st.lastRoom === creep.pos.roomName;
    st.stuck = consecutive && samePos ? st.stuck + 1 : 0;
  }

  const stuck = st !== undefined && st.stuck >= CONFIG.movement.stuckTicks;
  if (st === undefined || st.dest !== dest || stuck || st.path.length === 0) {
    st = {
      dest,
      path: findPath(creep.pos, pos, range, stuck).path,
      lastX: creep.pos.x,
      lastY: creep.pos.y,
      lastRoom: creep.pos.roomName,
      lastTick: Game.time,
      stuck: 0,
    };
    travel.set(creep.name, st);
    if (st.path.length === 0) return giveUp(stuck); // not in range and no step possible: unreachable
  }

  let result = creep.moveByPath(st.path);
  if (result === ERR_NOT_FOUND) {
    // Pushed off the path (or the path ran out): repath once from here.
    st.path = findPath(creep.pos, pos, range, false).path;
    if (st.path.length === 0) return giveUp(false);
    result = creep.moveByPath(st.path);
  }

  st.lastX = creep.pos.x;
  st.lastY = creep.pos.y;
  st.lastRoom = creep.pos.roomName;
  st.lastTick = Game.time;

  if (CONFIG.movement.visualizePaths) {
    const pts = st.path.filter((p) => p.roomName === creep.room.name);
    if (pts.length > 0) creep.room.visual.poly(pts, { stroke: "#88ccff", opacity: 0.3, lineStyle: "dashed" });
  }
  return result;
}
