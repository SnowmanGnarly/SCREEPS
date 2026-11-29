// Remote harvester: mines one source in a remote room and keeps its own container.
//   no container  → place a site on the tile where the path home leaves the source,
//                   then alternate harvest (until full) / build (until empty)
//   container     → stand on it and harvest; overflow lands in the container;
//                   repair it from its own CARRY when it drops below containerRepairBelow
// Avoided remote (hostiles / invader core) → go home and wait until it's safe.

import { CONFIG } from "../config";
import { creepsOf } from "../kernel/creepIndex";
import { isAvoided } from "../kernel/IntelManager";
import { getRoomState, type RoomState } from "../kernel/roomState";
import { planPath, travelTo } from "../utils/movement";
import { hasEnergy, updateWorking } from "./common";
import { goToRoom, parkHome } from "./travel";

/** Heap: last container placement attempt per source (avoids retrying every tick). */
const placed = new Map<string, number>();

function assignSource(creep: Creep, state: RoomState): Source | undefined {
  const peers = (creepsOf(creep.memory.home)?.byRole.get("remoteHarvester") ?? []).filter(
    (c) => c !== creep && c.memory.targetRoom === creep.memory.targetRoom,
  );
  let best: Source | undefined;
  let bestCount = Infinity;
  for (const s of state.sources) {
    const n = peers.filter((c) => c.memory.sourceId === s.id).length;
    if (n < bestCount) {
      best = s;
      bestCount = n;
    }
  }
  if (best !== undefined) creep.memory.sourceId = best.id;
  return best;
}

function placeContainer(creep: Creep, source: Source): void {
  const last = placed.get(source.id);
  if (last !== undefined && Game.time - last < 50) return;
  placed.set(source.id, Game.time);

  let spot: RoomPosition | undefined;
  const storage = Game.rooms[creep.memory.home]?.storage;
  if (storage !== undefined) {
    const first = planPath(source.pos, storage.pos, 1)[0];
    if (first !== undefined && first.roomName === source.pos.roomName && first.isNearTo(source)) spot = first;
  }
  if (spot === undefined) {
    const terrain = source.room.getTerrain();
    for (let dx = -1; dx <= 1 && spot === undefined; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const x = source.pos.x + dx;
        const y = source.pos.y + dy;
        if ((dx === 0 && dy === 0) || x < 1 || x > 48 || y < 1 || y > 48) continue;
        if ((terrain.get(x, y) & TERRAIN_MASK_WALL) === 0) {
          spot = new RoomPosition(x, y, source.pos.roomName);
          break;
        }
      }
    }
  }
  if (spot !== undefined) source.room.createConstructionSite(spot, STRUCTURE_CONTAINER);
}

export function runRemoteHarvester(creep: Creep): void {
  const target = creep.memory.targetRoom;
  if (target === undefined || isAvoided(target)) {
    parkHome(creep);
    return;
  }
  if (!goToRoom(creep, target)) return; // also steps off the exit tile it arrived on

  const state = getRoomState(creep.room);
  const assigned = creep.memory.sourceId !== undefined ? Game.getObjectById(creep.memory.sourceId) : null;
  const source = assigned ?? assignSource(creep, state);
  if (source === undefined) return;

  const container = state.sourceContainers.get(source.id);
  if (container !== undefined) {
    if (!creep.pos.isEqualTo(container.pos)) {
      const occupant = container.pos.lookFor(LOOK_CREEPS)[0];
      if (occupant === undefined) travelTo(creep, container, 0);
      else if (!creep.pos.isNearTo(source)) travelTo(creep, source, 1);
    }
    if (!creep.pos.isNearTo(source)) return;
    if (container.hits < container.hitsMax * CONFIG.remote.containerRepairBelow && hasEnergy(creep)) {
      creep.repair(container);
    } else if (source.energy > 0) {
      creep.harvest(source);
    }
    return;
  }

  const site = state.sites.find((s) => s.structureType === STRUCTURE_CONTAINER && s.pos.isNearTo(source));
  if (site === undefined) placeContainer(creep, source);

  if (!creep.pos.isNearTo(source)) {
    travelTo(creep, source, 1);
    return;
  }
  if (updateWorking(creep) && site !== undefined) creep.build(site);
  else if (source.energy > 0) creep.harvest(source);
}
