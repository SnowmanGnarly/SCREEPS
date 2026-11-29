// Estimate remote-hauler demand from routes and completed loaded trips. The cache is heap-only.

import { CONFIG } from "../config";
import { completePath, roomMatrix } from "../utils/movement";
import { getRoomState, type RoomState } from "./roomState";

interface TravelEstimate {
  outbound: number;
  inbound: number;
}

interface CachedEstimate extends TravelEstimate {
  expires: number;
  storage: Id<StructureStorage>;
}

interface ReturnSample {
  duration: number;
  count: number;
  tick: number;
  storage: Id<StructureStorage>;
}

const estimates = new Map<string, CachedEstimate>();
const starts = new Map<string, { remote: string; storage: Id<StructureStorage>; tick: number }>();
const returns = new Map<string, ReturnSample>();
const ESTIMATE_TTL = 1_000;
const SAMPLE_TTL = 2_000;
const MAX_RETURN_TICKS = 500;

const routeKey = (home: string, remote: string): string => home + ">" + remote;

export function sweepRemoteHauling(): void {
  if (Game.time % 500 !== 0) return;
  for (const [key, entry] of estimates) if (entry.expires <= Game.time) estimates.delete(key);
  for (const [key, entry] of returns) if (Game.time - entry.tick >= SAMPLE_TTL) returns.delete(key);
  for (const [name, entry] of starts) {
    if (Game.creeps[name] === undefined || Game.time - entry.tick > MAX_RETURN_TICKS) starts.delete(name);
  }
}

/** Full CARRY:MOVE bodies move one tile per tick on roads/plains and take five on bare swamps. */
function loadedTicks(path: readonly RoomPosition[]): number {
  let total = 0;
  let roomName: string | undefined;
  let terrain: RoomTerrain | undefined;
  let matrix: CostMatrix | undefined;
  for (const pos of path) {
    if (pos.roomName !== roomName) {
      roomName = pos.roomName;
      terrain = Game.map.getRoomTerrain(roomName);
      const room = Game.rooms[roomName];
      matrix = room === undefined ? undefined : roomMatrix(room);
    }
    const swamp = ((terrain?.get(pos.x, pos.y) ?? 0) & TERRAIN_MASK_SWAMP) !== 0;
    total += swamp && matrix?.get(pos.x, pos.y) !== 1 ? 5 : 1;
  }
  return total;
}

function estimatedTrip(state: RoomState, remote: string, key: string): TravelEstimate {
  const storage = state.storage;
  const fallback = CONFIG.remote.defaultDistance;
  const cached = estimates.get(key);
  if (cached !== undefined && cached.storage === storage?.id && cached.expires > Game.time) return cached;

  const room = Game.rooms[remote];
  if (storage === undefined || room === undefined) return { outbound: fallback, inbound: fallback };
  const remoteState = getRoomState(room);
  if (remoteState.sources.length === 0) return { outbound: fallback, inbound: fallback };

  let outbound = 0;
  let inbound = 0;
  let incomplete = false;
  for (const source of remoteState.sources) {
    const pickup = remoteState.sourceContainers.get(source.id) ?? source;
    const path = completePath(storage.pos, pickup.pos);
    if (path === undefined) {
      outbound += fallback;
      inbound += fallback;
      incomplete = true;
    } else {
      outbound += path.length;
      inbound += loadedTicks(path);
    }
  }

  const count = remoteState.sources.length;
  const estimate = {
    outbound: Math.max(1, Math.ceil(outbound / count)),
    inbound: Math.max(1, Math.ceil(inbound / count)),
    expires: Game.time + (incomplete ? CONFIG.remote.refreshTicks : ESTIMATE_TTL),
    storage: storage.id,
  };
  estimates.set(key, estimate);
  return estimate;
}

export function remoteRoundTrip(state: RoomState, remote: string): number {
  const key = routeKey(state.room.name, remote);
  const estimate = estimatedTrip(state, remote, key);
  const recent = returns.get(key);
  const measured = recent !== undefined && recent.storage === state.storage?.id &&
    recent.count >= 2 && Game.time - recent.tick < SAMPLE_TTL;
  const inbound = measured ? recent.duration : estimate.inbound;
  return Math.ceil(estimate.outbound + inbound) + CONFIG.remote.haulerTurnaroundTicks;
}

export function resetRemoteReturn(creepName: string): void {
  starts.delete(creepName);
}

/** Time the loaded leg from the remote to the home storage, excluding time spent waiting to fill. */
export function recordRemoteReturn(creep: Creep, remote: string): number | undefined {
  const home = creep.memory.home;
  const storage = Game.rooms[home]?.storage;
  if (storage === undefined) {
    resetRemoteReturn(creep.name);
    return undefined;
  }

  const previous = starts.get(creep.name);
  if (creep.room.name === remote && (previous?.storage !== storage.id || previous.remote !== remote)) {
    starts.set(creep.name, { storage: storage.id, remote, tick: Game.time });
    return undefined;
  }
  if (previous?.storage !== storage.id || previous.remote !== remote || creep.room.name !== home || !creep.pos.isNearTo(storage)) {
    return undefined;
  }

  starts.delete(creep.name);
  const duration = Game.time - previous.tick;
  if (duration <= 0 || duration > MAX_RETURN_TICKS) return undefined;
  const key = routeKey(home, remote);
  const existing = returns.get(key);
  const recent = existing !== undefined && existing.storage === storage.id && Game.time - existing.tick < SAMPLE_TTL;
  returns.set(key, {
    duration: recent ? (3 * existing.duration + duration) / 4 : duration,
    count: recent ? existing.count + 1 : 1,
    tick: Game.time,
    storage: storage.id,
  });
  return duration;
}
