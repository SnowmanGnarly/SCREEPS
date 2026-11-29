// Remote mining from RCL 4+ rooms with a built storage.
//
// Selection (heap, refreshed every CONFIG.remote.refreshTicks): adjacent, scouted rooms with a
// controller, no owner, unreserved or reserved by us, 1–2 sources, no invader core and no armed
// hostiles — and not already mined by another of our rooms. Rooms already being mined stay
// selected while they remain structurally valid; threats only *pause* them (IntelManager's
// avoidUntil), which also recalls the remote creeps (see the remote roles).
//
// Demand per remote: one remoteHarvester per source, a reserver whenever the reservation is
// missing or running low, and remoteHaulers sized by the storage → source round trip.

import { CONFIG } from "../config";
import { bodyFor } from "../utils/bodyBuilder";
import { isDangerous } from "../utils/combat";
import { logInfo } from "../utils/logger";
import { isControllerRoom, myUsername } from "../utils/roomName";
import type { RoomCreeps } from "./creepIndex";
import { intelOf, isAvoided, roomsWithin, sameZone } from "./IntelManager";
import { remoteRoundTrip } from "./remoteHauling";
import type { RoomState } from "./roomState";
import { countsTowardTarget, roleList, type SpawnRequest, weight } from "./spawnTypes";

const REMOTE_ROLES: readonly RoleName[] = ["remoteHarvester", "remoteHauler", "reserver"];

/** home → selected remote rooms. Heap only. */
const selections = new Map<string, { tick: number; rooms: string[] }>();
export function remotesOf(home: string): string[] {
  return selections.get(home)?.rooms ?? [];
}

/** Could ever be a remote of ours (ignores transient threats). */
function structurallyOk(remote: string, home: string): boolean {
  if (!isControllerRoom(remote) || !sameZone(remote, home)) return false;
  const intel = intelOf(remote);
  if (intel?.lastSeen === undefined) return false;
  if (intel.owner !== undefined) return false;
  if (intel.reserver !== undefined && intel.reserver !== myUsername()) return false;
  const sources = intel.sourceCount ?? 0;
  return sources >= 1 && sources <= 2;
}

/** Safe to start mining right now. */
function safeNow(remote: string): boolean {
  const intel = intelOf(remote);
  return !isAvoided(remote) && intel?.invaderCore !== true && (intel?.hostileCount ?? 0) === 0;
}

function claimedElsewhere(remote: string, home: string): boolean {
  for (const [h, s] of selections) if (h !== home && s.rooms.includes(remote)) return true;
  return false;
}

/** Per-room step: (re)select this room's remotes. */
export function refreshRemotes(state: RoomState, creeps: RoomCreeps | undefined): void {
  const home = state.room.name;
  const prev = selections.get(home);
  if (prev !== undefined && Game.time - prev.tick < CONFIG.remote.refreshTicks) return;

  if (state.rcl < CONFIG.remote.fromRcl || state.storage === undefined) {
    selections.set(home, { tick: Game.time, rooms: [] });
    return;
  }

  // Keep what we already mine — including rooms our creeps work in (survives a global reset).
  const current = new Set(prev?.rooms ?? []);
  for (const role of REMOTE_ROLES) {
    for (const c of roleList(creeps, role)) if (c.memory.targetRoom !== undefined) current.add(c.memory.targetRoom);
  }
  const keep = [...current].filter((r) => structurallyOk(r, home) && !claimedElsewhere(r, home));
  const fresh = roomsWithin(home, 1)
    .filter((r) => !keep.includes(r) && structurallyOk(r, home) && safeNow(r) && !claimedElsewhere(r, home))
    .sort((a, b) => (intelOf(b)?.sourceCount ?? 0) - (intelOf(a)?.sourceCount ?? 0));
  const rooms = [...keep, ...fresh].slice(0, CONFIG.remote.maxRemotesPerRoom);

  for (const r of rooms) {
    if (!(prev?.rooms ?? []).includes(r)) logInfo(`${home}: remote mining ${r} (${intelOf(r)?.sourceCount ?? "?"} sources)`);
  }
  selections.set(home, { tick: Game.time, rooms });
}

export function remoteRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  const home = state.room.name;
  if (state.hostiles.some(isDangerous)) return []; // home first
  const me = myUsername();
  const lead = CONFIG.remote.prespawnTicks;
  const out: SpawnRequest[] = [];

  for (const remote of remotesOf(home)) {
    if (isAvoided(remote)) continue; // paused until safe
    const sources = intelOf(remote)?.sourceCount ?? 0;
    if (sources === 0) continue;
    const mine = (role: RoleName): Creep[] => roleList(creeps, role).filter((c) => c.memory.targetRoom === remote);

    // Harvesters: one per source.
    const harvesters = mine("remoteHarvester");
    const liveHarvesters = harvesters.filter((c) => countsTowardTarget(c, lead)).length;
    for (let n = liveHarvesters; n < sources; n++) {
      out.push({
        role: "remoteHarvester",
        kind: "remoteHarvester",
        priority: weight(36, 34, n),
        memory: { role: "remoteHarvester", home, targetRoom: remote, working: false },
      });
    }

    // Reserver: when the reservation is missing, not ours, or running low.
    const room = Game.rooms[remote];
    const reservation = room?.controller?.reservation;
    const reservers = mine("reserver").filter((c) => countsTowardTarget(c, lead));
    const needReserve =
      room === undefined ||
      reservation === undefined ||
      reservation.username !== me ||
      reservation.ticksToEnd < CONFIG.remote.reserveRenewBelow;
    if (needReserve && reservers.length === 0 && state.room.energyCapacityAvailable >= BODYPART_COST[CLAIM] + BODYPART_COST[MOVE]) {
      out.push({ role: "reserver", kind: "reserver", priority: 32, memory: { role: "reserver", home, targetRoom: remote } });
    }

    // Haulers: sized by round trip, once something is being harvested.
    if (harvesters.length === 0) continue;
    const reserved = room !== undefined ? reservation?.username === me : reservers.length > 0;
    const regen = (reserved ? SOURCE_ENERGY_CAPACITY : SOURCE_ENERGY_NEUTRAL_CAPACITY) / ENERGY_REGEN_TIME;
    const trip = remoteRoundTrip(state, remote);
    const carryNeeded = Math.ceil((sources * regen * trip) / CARRY_CAPACITY);
    const full = bodyFor("remoteHauler", state.room);
    const carryPerBody = full === null ? 0 : full.filter((p) => p === CARRY).length;
    if (carryPerBody === 0) continue;
    const count = Math.min(CONFIG.remote.maxHaulersPerRemote, Math.ceil(carryNeeded / carryPerBody));
    const repeats = Math.max(2, Math.ceil(carryNeeded / count));
    const live = mine("remoteHauler").filter((c) => countsTowardTarget(c, lead)).length;
    for (let n = live; n < count; n++) {
      out.push({
        role: "remoteHauler",
        kind: "remoteHauler",
        priority: weight(33, 31, n),
        maxRepeats: repeats,
        memory: { role: "remoteHauler", home, targetRoom: remote, working: false },
      });
    }
  }
  return out;
}
