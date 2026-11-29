// Multi-room expansion: claim a target room and bootstrap it until it is self-sustaining.
//
// Target: Memory.settings.expansionTarget (console claimRoom("W1N1")) or CONFIG.expansion.targetRoom.
// Phases:   waiting-gcl  → Game.gcl.level must exceed the number of rooms we own
//           no-parent    → no owned room is RCL 4+ with enough storage within maxRouteRooms
//           claiming     → parent spawns one claimer at a time
//           bootstrapping→ controller is ours: place the first spawn site, parent keeps pioneers alive
//           done         → the room has its own spawn at doneAtRcl (console target is cleared)
// Status and parent choice live in heap; only the target name is in Memory.

import { CONFIG } from "../config";
import { isControllerRoom } from "../utils/roomName";
import { isDangerous } from "../utils/combat";
import { logInfo, logWarn } from "../utils/logger";
import { myUsername } from "../utils/roomName";
import type { RoomCreeps } from "./creepIndex";
import { blocksTravel, intelOf, isAvoided, roomsWithin, sameZone } from "./IntelManager";
import { getRoomState, type RoomState, storageEnergy } from "./roomState";
import { countsTowardTarget, roleList, type SpawnRequest, weight } from "./spawnTypes";

export type ExpansionPhase = "none" | "waiting-gcl" | "no-parent" | "claiming" | "bootstrapping" | "done";

export interface ExpansionStatus {
  tick: number;
  phase: ExpansionPhase;
  target?: string;
  parent?: string;
  /** e.g. "GCL 1, own 1" */
  detail?: string;
}

let status: ExpansionStatus = { tick: -1, phase: "none" };
let chosen: { target: string; parent: string } | undefined;
const spawnSpots = new Map<string, { x: number; y: number } | null>();

export function expansionStatus(): ExpansionStatus | undefined {
  return Game.time - status.tick <= 1 ? status : undefined;
}

export function expansionTarget(): string | undefined {
  return Memory.settings?.expansionTarget ?? CONFIG.expansion.targetRoom;
}

export function ownedRoomCount(): number {
  let n = 0;
  for (const name in Game.rooms) if (Game.rooms[name]?.controller?.my === true) n++;
  return n;
}

function controllerIsMine(target: string): boolean {
  const ctl = Game.rooms[target]?.controller;
  if (ctl !== undefined) return ctl.my;
  const me = myUsername();
  return me !== undefined && intelOf(target)?.owner === me;
}

/** The target is ours with its own spawn at doneAtRcl: nothing left to expand. */
export function isDone(target: string): boolean {
  const room = Game.rooms[target];
  const ctl = room?.controller;
  if (room === undefined || ctl === undefined || !ctl.my) return false;
  return ctl.level >= CONFIG.expansion.doneAtRcl && room.find(FIND_MY_SPAWNS).length > 0;
}

const expansionRoutes = new Map<string, { tick: number; length: number }>();
const ROUTE_RECHECK = 100;

function routeLength(from: string, to: string): number {
  const key = `${from}:${to}`;
  const cached = expansionRoutes.get(key);
  if (cached !== undefined && Game.time - cached.tick < ROUTE_RECHECK) return cached.length;
  if (expansionRoutes.size > 50) {
    for (const [k, item] of expansionRoutes) if (Game.time - item.tick >= ROUTE_RECHECK) expansionRoutes.delete(k);
  }
  const route = Game.map.findRoute(from, to, {
    routeCallback: (roomName) => (roomName !== to && roomName !== from && blocksTravel(roomName) ? Infinity : 1),
  });
  const length = route === ERR_NO_PATH ? Infinity : route.length;
  expansionRoutes.set(key, { tick: Game.time, length });
  return length;
}

function underThreat(state: RoomState): boolean {
  return state.hostiles.some(isDangerous);
}

/** Smallest claimer body: a parent below this capacity could never spawn one. */
const CLAIMER_COST = BODYPART_COST[CLAIM] + BODYPART_COST[MOVE];

/**
 * Keeps the parent once chosen; re-picks only if it stops being a valid owned RCL 4+ room.
 * While a claim is still needed, the parent must also afford a claimer (an RCL 4 room that lost
 * extensions can drop below 650 capacity).
 */
function pickParent(target: string, needClaimer: boolean): string | undefined {
  const eligible = (room: Room | undefined): room is Room => {
    if (room?.controller?.my !== true || room.controller.level < 4 || room.name === target) return false;
    if (needClaimer && room.energyCapacityAvailable < CLAIMER_COST) return false;
    const state = getRoomState(room);
    return state.spawns.length > 0 && storageEnergy(state) >= CONFIG.expansion.minStorage && !underThreat(state);
  };
  if (chosen !== undefined && chosen.target === target) {
    const room = Game.rooms[chosen.parent];
    if (eligible(room) && routeLength(room.name, target) <= CONFIG.expansion.maxRouteRooms) {
      return chosen.parent;
    }
  }
  let best: string | undefined;
  let bestLen = Infinity;
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (!eligible(room)) continue;
    const len = routeLength(name, target);
    if (len <= CONFIG.expansion.maxRouteRooms && len < bestLen) {
      best = name;
      bestLen = len;
    }
  }
  chosen = best !== undefined ? { target, parent: best } : undefined;
  return best;
}

/** Freshly scouted, neutral rooms ranked by source count and route length from an eligible parent. */
export function expansionCandidates(): Array<{ target: string; parent: string; sources: number; rooms: number }> {
  const result = new Map<string, { target: string; parent: string; sources: number; rooms: number }>();
  const me = myUsername();
  for (const home of Object.values(Game.rooms)) {
    if (home.controller?.my !== true || home.controller.level < 4 || home.energyCapacityAvailable < CLAIMER_COST) continue;
    const state = getRoomState(home);
    if (state.spawns.length === 0 || storageEnergy(state) < CONFIG.expansion.minStorage || underThreat(state)) continue;
    for (const target of roomsWithin(home.name, CONFIG.intel.scoutRange)) {
      if (!isControllerRoom(target) || !sameZone(target, home.name) || isAvoided(target)) continue;
      const intel = intelOf(target);
      if (intel?.lastSeen === undefined || Game.time - intel.lastSeen > CONFIG.intel.staleTicks) continue;
      if (intel.owner !== undefined || (intel.reserver !== undefined && intel.reserver !== me)) continue;
      const sources = intel.sourceCount ?? 0;
      if (sources === 0) continue;
      const rooms = routeLength(home.name, target);
      if (rooms > CONFIG.expansion.maxRouteRooms || (result.get(target)?.rooms ?? Infinity) <= rooms) continue;
      result.set(target, { target, parent: home.name, sources, rooms });
    }
  }
  return [...result.values()].sort((a, b) => b.sources - a.sources || a.rooms - b.rooms || a.target.localeCompare(b.target));
}

/** Wall-count prefix sums so "is this 5×5 block open?" is O(1). */
function wallPrefix(terrain: RoomTerrain): number[][] {
  const p: number[][] = Array.from({ length: 51 }, () => new Array<number>(51).fill(0));
  for (let x = 0; x < 50; x++) {
    for (let y = 0; y < 50; y++) {
      const wall = (terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0 ? 1 : 0;
      const row = p[x + 1] as number[];
      row[y + 1] = wall + ((p[x] as number[])[y + 1] ?? 0) + (row[y] ?? 0) - ((p[x] as number[])[y] ?? 0);
    }
  }
  return p;
}

function wallsIn(p: number[][], x0: number, y0: number, x1: number, y1: number): number {
  const at = (x: number, y: number): number => (p[x] as number[])[y] ?? 0;
  return at(x1 + 1, y1 + 1) - at(x0, y1 + 1) - at(x1 + 1, y0) + at(x0, y0);
}

/** Open 5×5 tile ≥3 from sources/controller/mineral and ≥5 from exits, nearest to them all. */
function chooseSpawnSpot(room: Room): { x: number; y: number } | null {
  const p = wallPrefix(room.getTerrain());
  const keepAway: RoomPosition[] = [
    ...room.find(FIND_SOURCES).map((s) => s.pos),
    ...room.find(FIND_MINERALS).map((m) => m.pos),
  ];
  if (room.controller !== undefined) keepAway.push(room.controller.pos);
  const scoreFrom: RoomPosition[] = room.find(FIND_SOURCES).map((s) => s.pos);
  if (room.controller !== undefined) scoreFrom.push(room.controller.pos);
  const occupied = new Set(room.find(FIND_STRUCTURES).map((s) => s.pos.x * 50 + s.pos.y));

  let best: { x: number; y: number } | null = null;
  let bestScore = Infinity;
  for (let x = 5; x <= 44; x++) {
    for (let y = 5; y <= 44; y++) {
      if (wallsIn(p, x - 2, y - 2, x + 2, y + 2) > 0) continue;
      if (occupied.has(x * 50 + y)) continue;
      if (keepAway.some((pos) => pos.getRangeTo(x, y) < 3)) continue;
      let score = 0;
      for (const pos of scoreFrom) score += pos.getRangeTo(x, y);
      if (score < bestScore) {
        best = { x, y };
        bestScore = score;
      }
    }
  }
  return best;
}

function placeSpawnSite(target: string): void {
  if (Game.time % 20 !== 0) return;
  const room = Game.rooms[target];
  if (room === undefined || room.controller?.my !== true) return;
  if (room.find(FIND_MY_SPAWNS).length > 0) return;
  if (room.find(FIND_MY_CONSTRUCTION_SITES, { filter: (s) => s.structureType === STRUCTURE_SPAWN }).length > 0) return;

  let spot = spawnSpots.get(target);
  if (spot === undefined) {
    spot = chooseSpawnSpot(room);
    spawnSpots.set(target, spot);
  }
  if (spot === null) {
    logWarn(`expand:spot:${target}`, `${target}: no open 5×5 spot for a spawn — place a spawn site manually.`);
    return;
  }
  const rc = room.createConstructionSite(spot.x, spot.y, STRUCTURE_SPAWN, `Spawn_${target}`);
  if (rc === OK) logInfo(`${target}: placed spawn site at ${spot.x},${spot.y}.`);
  else spawnSpots.delete(target); // re-plan next time
}

/** Empire-level step: work out the expansion phase and place the first spawn site. */
export function runExpansion(): void {
  const target = expansionTarget();
  if (target === undefined) {
    status = { tick: Game.time, phase: "none" };
    return;
  }

  if (isDone(target)) {
    if (Memory.settings?.expansionTarget === target) {
      delete Memory.settings.expansionTarget;
      logInfo(`Expansion to ${target} complete: it has its own spawn at RCL ${CONFIG.expansion.doneAtRcl}+.`);
    }
    status = { tick: Game.time, phase: "done", target };
    return;
  }

  const mine = controllerIsMine(target);
  const owned = ownedRoomCount();
  if (!mine && Game.gcl.level <= owned) {
    status = { tick: Game.time, phase: "waiting-gcl", target, detail: `GCL ${Game.gcl.level}, own ${owned}` };
    return;
  }

  const parent = pickParent(target, !mine);
  if (parent === undefined) {
    const capacity = mine ? "" : ` + ${CLAIMER_COST} energy capacity`;
    status = {
      tick: Game.time,
      phase: "no-parent",
      target,
      detail: `need RCL 4 + ${CONFIG.expansion.minStorage / 1000}k storage${capacity} within ${CONFIG.expansion.maxRouteRooms} rooms`,
    };
    return;
  }

  status = { tick: Game.time, phase: mine ? "bootstrapping" : "claiming", target, parent };
  if (mine) placeSpawnSite(target);
}

/** Spawn demand for the parent room: a claimer, then pioneers. */
export function expansionRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  const s = expansionStatus();
  if (s === undefined || s.parent !== state.room.name || s.target === undefined) return [];
  if (underThreat(state)) return [];
  const home = state.room.name;
  const target = s.target;

  if (s.phase === "claiming") {
    const claimers = roleList(creeps, "claimer").filter((c) => c.memory.targetRoom === target);
    if (claimers.length > 0) return [];
    return [{ role: "claimer", kind: "claimer", priority: 45, memory: { role: "claimer", home, targetRoom: target } }];
  }

  if (s.phase === "bootstrapping") {
    const live = roleList(creeps, "pioneer").filter(
      (c) => c.memory.targetRoom === target && countsTowardTarget(c, CONFIG.remote.prespawnTicks),
    ).length;
    const out: SpawnRequest[] = [];
    for (let n = live; n < CONFIG.expansion.pioneers; n++) {
      out.push({
        role: "pioneer",
        kind: "worker",
        priority: weight(44, 42, n),
        memory: { role: "pioneer", home, targetRoom: target, working: false },
      });
    }
    return out;
  }
  return [];
}
