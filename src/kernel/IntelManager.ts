// Room intel + scouting.
//
// Every visible room is recorded each tick into Memory.rooms[name] — primitives only (lastSeen,
// owner, reserver, sourceCount, hostileCount, invaderCore, avoidUntil), so intel survives global
// resets without bloating Memory. Neighbour lists, room status and scan timers live in heap.
//
// A room is avoided (pathing + remote mining) while armed hostiles are in it — until they
// would have died of old age, capped — or while an invader core is seen there. Seeing the
// room clear again lifts the avoid early.
//
// Intel comes from anything that gives vision: our creeps (scouts, remotes) and, at RCL 8, the
// observer sweep (bottom of this file), which observes the stalest room in range each tick so
// record() writes its intel the tick after. Rooms with an observer don't spawn scouts.

import { CONFIG } from "../config";
import { isArmed } from "../utils/combat";
import { roomStatic } from "../utils/heap";
import { logError } from "../utils/logger";
import { isSourceKeeperRoom, myUsername, roomToWorld, worldToRoom } from "../utils/roomName";
import type { RoomCreeps } from "./creepIndex";
import type { Placement, PlacementCtx } from "./layout";
import { getRoomState, type RoomState } from "./roomState";
import { roleList, type SpawnRequest } from "./spawnTypes";

function rooms(): Record<string, RoomMemory> {
  return (Memory.rooms ??= {});
}

export function intelOf(roomName: string): RoomMemory | undefined {
  return Memory.rooms?.[roomName];
}

export function isAvoided(roomName: string): boolean {
  const until = intelOf(roomName)?.avoidUntil;
  return until !== undefined && until > Game.time;
}

/** Rooms travel routes around (callers exempt their own origin and destination). */
export function blocksTravel(roomName: string): boolean {
  if (isSourceKeeperRoom(roomName)) return true;
  const intel = intelOf(roomName);
  if (intel === undefined) return false;
  if (intel.avoidUntil !== undefined && intel.avoidUntil > Game.time) return true;
  return intel.owner !== undefined && intel.owner !== myUsername();
}

function setField<K extends keyof RoomMemory>(m: RoomMemory, key: K, value: RoomMemory[K] | undefined): void {
  if (value === undefined) delete m[key];
  else m[key] = value;
}

/** Heap: last invader-core scan per room. */
const coreScans = new Map<string, number>();

function record(room: Room): void {
  const mem = rooms();
  const intel = (mem[room.name] ??= {});
  const ctl = room.controller;
  intel.lastSeen = Game.time;
  setField(intel, "owner", ctl?.owner?.username);
  setField(intel, "reserver", ctl?.reservation?.username);
  intel.sourceCount = roomStatic(room).sourceIds.length;

  const allies = CONFIG.defense.allies;
  const armed = room.find(FIND_HOSTILE_CREEPS, {
    filter: (c) => c.owner.username !== "Source Keeper" && !allies.includes(c.owner.username) && isArmed(c),
  });
  setField(intel, "hostileCount", armed.length > 0 ? armed.length : undefined);

  const lastScan = coreScans.get(room.name);
  if (lastScan === undefined || Game.time - lastScan >= CONFIG.intel.coreScanTicks) {
    coreScans.set(room.name, Game.time);
    const core = room.find(FIND_HOSTILE_STRUCTURES, {
      filter: (s) => s.structureType === STRUCTURE_INVADER_CORE,
    }).length;
    setField(intel, "invaderCore", core > 0 ? true : undefined);
  }

  // Our own rooms are defended by DefenseManager, never "avoided".
  if (ctl?.my === true) {
    delete intel.avoidUntil;
    return;
  }

  let until = 0;
  if (armed.length > 0) {
    let ttl = 0;
    for (const c of armed) ttl = Math.max(ttl, c.ticksToLive ?? CONFIG.intel.avoidTicks);
    until = Game.time + Math.min(ttl, CONFIG.intel.avoidTicks);
  }
  if (intel.invaderCore === true) until = Math.max(until, Game.time + CONFIG.intel.coreAvoidTicks);

  if (until > 0) {
    if ((intel.avoidUntil ?? 0) < until) intel.avoidUntil = until;
  } else {
    delete intel.avoidUntil; // visible and clear: safe again
  }
}

function forget(): void {
  const mem = rooms();
  for (const name in mem) {
    const intel = mem[name];
    if (intel === undefined) continue;
    if (Game.rooms[name]?.controller?.my === true) continue;
    const stale = intel.lastSeen === undefined || Game.time - intel.lastSeen > CONFIG.intel.forgetAfter;
    if (stale && !isAvoided(name)) delete mem[name];
  }
}

/** Empire-level: record intel for every visible room. */
export function runIntel(): void {
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (room === undefined) continue;
    try {
      record(room);
    } catch (err) {
      logError(`intel ${name}`, err);
    }
  }
  if (Game.time % 1000 === 0) forget();
  try {
    runObservers();
  } catch (err) {
    logError("observers", err);
  }
}

// ---------------------------------------------------------------------------
// Neighbourhood + scouting
// ---------------------------------------------------------------------------

const neighbours = new Map<string, string[]>();
const statuses = new Map<string, { tick: number; status: string }>();

/** Rooms within `range` exits of `home` (excluding home), nearest first. Static → heap. */
export function roomsWithin(home: string, range: number): string[] {
  const key = `${home}|${range}`;
  const cached = neighbours.get(key);
  if (cached !== undefined) return cached;
  const seen = new Set<string>([home]);
  const out: string[] = [];
  let frontier = [home];
  for (let d = 0; d < range; d++) {
    const next: string[] = [];
    for (const r of frontier) {
      const exits = Game.map.describeExits(r);
      if (exits === null) continue;
      for (const n of Object.values(exits)) {
        if (n === undefined || seen.has(n)) continue;
        seen.add(n);
        out.push(n);
        next.push(n);
      }
    }
    frontier = next;
  }
  neighbours.set(key, out);
  return out;
}

/** Room status ("normal" / "closed" / "novice" / "respawn"), cached in heap for 10k ticks. */
function roomStatus(name: string): string {
  const c = statuses.get(name);
  if (c !== undefined && Game.time - c.tick < 10_000) return c.status;
  const s = Game.map.getRoomStatus(name).status;
  statuses.set(name, { tick: Game.time, status: s });
  return s;
}

/** Same novice/respawn/normal zone as `home` (closed or mismatched zones are walled off). */
export function sameZone(roomName: string, home: string): boolean {
  const s = roomStatus(roomName);
  return s !== "closed" && s === roomStatus(home);
}

/** Rooms near `home` whose intel is missing or stale, stalest first. */
export function scoutTargets(home: string): string[] {
  const me = myUsername();
  const stale = CONFIG.intel.staleTicks;
  const out: Array<{ room: string; seen: number }> = [];
  for (const r of roomsWithin(home, CONFIG.intel.scoutRange)) {
    if (isSourceKeeperRoom(r) || isAvoided(r) || !sameZone(r, home)) continue;
    const intel = intelOf(r);
    const seen = intel?.lastSeen ?? -1;
    if (intel?.owner !== undefined && intel.owner !== me) continue; // towers kill scouts
    if (seen >= 0 && Game.time - seen <= stale) continue;
    out.push({ room: r, seen });
  }
  out.sort((a, b) => a.seen - b.seen);
  return out.map((o) => o.room);
}

/**
 * One cheap [MOVE] scout per owned room (RCL 2+) while anything nearby needs (re)scouting —
 * unless the room has a working observer, whose sweep covers the whole neighbourhood.
 */
export function scoutRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  if (state.rcl < CONFIG.intel.scoutFromRcl) return [];
  if (state.observer !== undefined && state.rcl >= CONFIG.observer.fromRcl) return [];
  if (roleList(creeps, "scout").length > 0) return [];
  if (scoutTargets(state.room.name).length === 0) return [];
  return [{ role: "scout", kind: "scout", priority: 20, memory: { role: "scout", home: state.room.name } }];
}

// ---------------------------------------------------------------------------
// Observer (RCL 8)
// ---------------------------------------------------------------------------
//
// Each owned room with an observer observes one room per tick: the one in range whose intel is
// missing or oldest, once it is older than CONFIG.intel.staleTicks. Vision arrives next tick
// and record() above writes the usual intel — the observer adds nothing to Memory. All sweep
// bookkeeping (candidate list, observe ticks, idle timer) lives in heap and rebuilds itself.

/** ConstructionManager provider: the RCL 8 observer on the next hub slot (else near the storage). */
export function planObserverSite(ctx: PlacementCtx): Placement[] {
  if (ctx.rcl < CONFIG.observer.fromRcl || ctx.missing(STRUCTURE_OBSERVER) <= 0) return [];
  const storage = ctx.state.storage;
  const xy = ctx.freeHubSlots(1)[0] ?? (storage !== undefined ? ctx.freeTileNear(storage.pos, 3) : undefined);
  if (xy === undefined) return [];
  ctx.claim(xy);
  return [{ xy, type: STRUCTURE_OBSERVER }];
}

interface Sweep {
  builtAt: number;
  range: number;
  /** Non-closed rooms within `range` (linear distance) of the observer's room, nearest first. */
  rooms: string[];
  /** Room observed on `pendingTick`; it must be visible the tick after. */
  pending: string | undefined;
  pendingTick: number;
  /** Observations that gave no vision (a room off the world map); MAX_MISSES drops the room. */
  misses: Map<string, number>;
  /** No candidate can be due before this tick: the scan is skipped until then. */
  idleUntil: number;
}

/** Heap: sweep state per observer room. */
const sweeps = new Map<string, Sweep>();
/** Heap: room → tick it was last observed (by any of our observers). */
const observedAt = new Map<string, number>();

/** Candidate lists are rebuilt this often (room statuses change rarely). */
const SWEEP_TTL = 20_000;
/** An idle observer rescans at least this often (covers intel deleted outside record()). */
const IDLE_CAP = 100;
const MAX_MISSES = 2;

function buildSweep(home: string, range: number): Sweep {
  const found: Array<{ name: string; d: number; e: number }> = [];
  const c = roomToWorld(home);
  if (c !== undefined) {
    for (let dx = -range; dx <= range; dx++) {
      for (let dy = -range; dy <= range; dy++) {
        if (dx === 0 && dy === 0) continue;
        const name = worldToRoom(c.x + dx, c.y + dy);
        let status: string;
        try {
          status = roomStatus(name);
        } catch {
          continue; // not a room on this shard
        }
        if (status === "closed") continue;
        found.push({ name, d: Math.max(Math.abs(dx), Math.abs(dy)), e: dx * dx + dy * dy });
      }
    }
  }
  found.sort((a, b) => a.d - b.d || a.e - b.e);
  return {
    builtAt: Game.time,
    range,
    rooms: found.map((f) => f.name),
    pending: undefined,
    pendingTick: -1,
    misses: new Map(),
    idleUntil: 0,
  };
}

function dropCandidate(sweep: Sweep, name: string): void {
  sweep.rooms = sweep.rooms.filter((r) => r !== name);
  sweep.misses.delete(name);
}

/** One observer: settle last tick's observation, then observe the stalest due room (if any). */
function runObserver(room: Room, observer: StructureObserver, picked: Set<string>): void {
  const now = Game.time;
  const range = Math.min(CONFIG.observer.range, OBSERVER_RANGE);
  let sweep = sweeps.get(room.name);
  if (sweep === undefined || sweep.range !== range || now - sweep.builtAt >= SWEEP_TTL) {
    sweep = buildSweep(room.name, range);
    sweeps.set(room.name, sweep);
  }

  // Last tick's target must be visible now; no vision means it doesn't exist on this shard.
  const pending = sweep.pending;
  if (pending !== undefined) {
    if (sweep.pendingTick === now - 1) {
      if (Game.rooms[pending] !== undefined) {
        sweep.misses.delete(pending);
      } else {
        const n = (sweep.misses.get(pending) ?? 0) + 1;
        if (n >= MAX_MISSES) dropCandidate(sweep, pending);
        else sweep.misses.set(pending, n);
      }
    }
    sweep.pending = undefined;
  }
  if (now < sweep.idleUntil) return;

  const stale = CONFIG.intel.staleTicks;
  const revisit = CONFIG.observer.minRevisitTicks;
  const mem: Partial<Record<string, RoomMemory>> | undefined = Memory.rooms;
  let best: string | undefined;
  let bestSeen = Infinity;
  let nextDue = now + IDLE_CAP;
  for (const name of sweep.rooms) {
    const seen = mem?.[name]?.lastSeen ?? -1;
    // Due once intel is missing or older than `stale` and the last observe is `revisit` ago.
    let due = seen < 0 ? now : seen + stale + 1;
    const obs = observedAt.get(name);
    if (obs !== undefined && obs + revisit > due) due = obs + revisit;
    if (due > now || picked.has(name) || Game.rooms[name] !== undefined) {
      if (due < nextDue) nextDue = Math.max(due, now + 1);
      continue;
    }
    if (seen < bestSeen) {
      best = name;
      bestSeen = seen;
    }
  }
  if (best === undefined) {
    sweep.idleUntil = nextDue;
    return;
  }

  const rc = observer.observeRoom(best);
  if (rc === OK) {
    observedAt.set(best, now);
    picked.add(best);
    sweep.pending = best;
    sweep.pendingTick = now;
  } else if (rc === ERR_NOT_IN_RANGE || rc === ERR_INVALID_ARGS) {
    dropCandidate(sweep, best); // can never succeed from here
  }
}

/** Every owned RCL 8 room with an observer observes one stale room per tick. */
function runObservers(): void {
  const picked = new Set<string>(); // rooms already targeted this tick
  const active = new Set<string>();
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    const ctl = room?.controller;
    if (room === undefined || ctl?.my !== true || ctl.level < CONFIG.observer.fromRcl) continue;
    try {
      const observer = getRoomState(room).observer;
      if (observer === undefined) continue;
      active.add(name);
      runObserver(room, observer, picked);
    } catch (err) {
      logError(`observer ${name}`, err);
    }
  }

  if (Game.time % 1000 === 0) {
    for (const home of sweeps.keys()) if (!active.has(home)) sweeps.delete(home);
    const revisit = CONFIG.observer.minRevisitTicks;
    for (const [r, t] of observedAt) if (Game.time - t >= revisit) observedAt.delete(r);
  }
}
