// Builder: storage/containers → piles → (bootstrap) harvest, then build by priority:
// spawn → source container → tower, rampart → extension → link → storage → terminal/extractor
// → other containers, anything else → road.
// No sites: repair damaged structures (hysteresis repairBelow → repairUntil), else upgrade.
// While storage is below its reserve floor, only essential repairs happen and idle builders
// don't upgrade. The current job is kept in creep.memory.targetId so the builder doesn't hop.

import { CONFIG } from "../config";
import { isCoreRoadTile } from "../kernel/RoadPlanner";
import { isEssentialRepair, reserveOk, type RoomState, siteDeferred } from "../kernel/roomState";
import { destUnreachable, travelBlocked, travelTo } from "../utils/movement";
import { closest, gatherEnergy, hasEnergy, stateOf, updateWorking, upgrade } from "./common";

type Job = ConstructionSite | Structure;

function siteTier(site: ConstructionSite, state: RoomState): number {
  switch (site.structureType) {
    case STRUCTURE_SPAWN:
      return 0;
    case STRUCTURE_CONTAINER:
      return state.sources.some((s) => site.pos.isNearTo(s)) ? 1 : 7;
    case STRUCTURE_TOWER:
    case STRUCTURE_RAMPART: // a rampart site completes for 1 energy; towers then keep it alive
      return 2;
    case STRUCTURE_EXTENSION:
      return 3;
    case STRUCTURE_LINK:
      return 4;
    case STRUCTURE_STORAGE:
      return 5;
    case STRUCTURE_TERMINAL:
    case STRUCTURE_EXTRACTOR:
      return 6;
    case STRUCTURE_ROAD:
      // Core roads (sources, controller) right after extensions: they make every hauler trip faster.
      return isCoreRoadTile(state.room.name, site.pos.x, site.pos.y) ? 3.5 : 8;
    default:
      return 7; // ramparts and anything else
  }
}

/** Repairs allowed right now: everything on a healthy reserve, essentials only below it. */
function repairAllowed(state: RoomState, s: Structure): boolean {
  return reserveOk(state) || isEssentialRepair(s);
}

/** Highest-priority construction site in the room, nearest first within its tier. */
export function pickSite(creep: Creep, state: RoomState): ConstructionSite | undefined {
  let bestTier = Infinity;
  let tier: ConstructionSite[] = [];
  for (const site of state.sites) {
    if (siteDeferred(state, site) || travelBlocked(creep, site, 3) || destUnreachable(site, 3)) continue;
    const t = siteTier(site, state);
    if (t < bestTier) {
      bestTier = t;
      tier = [site];
    } else if (t === bestTier) {
      tier.push(site);
    }
  }
  return closest(creep, tier);
}

function currentJob(creep: Creep, state: RoomState): Job | undefined {
  const id = creep.memory.targetId;
  if (id === undefined) return undefined;
  const obj = Game.getObjectById(id as Id<Job>);
  if (obj === null) return undefined;
  if (obj instanceof ConstructionSite) {
    return siteDeferred(state, obj) || travelBlocked(creep, obj, 3) || destUnreachable(obj, 3) ? undefined : obj;
  }
  // Repair job: done once it's healthy enough, or paused by a low reserve.
  if (!repairAllowed(state, obj)) return undefined;
  return obj.hits < obj.hitsMax * CONFIG.economy.repairUntil ? obj : undefined;
}

function chooseJob(creep: Creep, state: RoomState): Job | undefined {
  const job = currentJob(creep, state);
  // A fresh higher-priority site (e.g. a new spawn) pre-empts a repair job, not a build.
  if (job instanceof ConstructionSite) return job;
  const site = pickSite(creep, state);
  if (site !== undefined) return site;
  return job ?? closest(creep, state.damaged.filter((s) => repairAllowed(state, s)));
}

export function runBuilder(creep: Creep): void {
  if (!updateWorking(creep)) {
    if (gatherEnergy(creep)) return;
    if (!hasEnergy(creep)) {
      // Nothing to gather: park near the spawn rather than blocking a source.
      const spawn = stateOf(creep).spawns[0];
      if (spawn !== undefined) travelTo(creep, spawn, 3);
      return;
    }
    creep.memory.working = true;
  }

  const state = stateOf(creep);
  const job = chooseJob(creep, state);
  if (job === undefined) {
    delete creep.memory.targetId;
    if (reserveOk(state)) {
      upgrade(creep);
    } else {
      const spawn = state.spawns[0];
      if (spawn !== undefined) travelTo(creep, spawn, 3); // hold the energy for the next site
    }
    return;
  }
  creep.memory.targetId = job.id;

  if (!creep.pos.inRangeTo(job, 3)) {
    travelTo(creep, job, 3);
    return;
  }
  if (job instanceof ConstructionSite) {
    if (creep.build(job) === ERR_INVALID_TARGET) clearSite(job);
  } else {
    creep.repair(job);
  }
}

/** An obstacle site can't be finished while a creep stands on it: nudge our own creep off. */
function clearSite(site: ConstructionSite): void {
  const occupant = site.pos.lookFor(LOOK_CREEPS)[0];
  if (occupant === undefined || !occupant.my) return;
  const terrain = site.room?.getTerrain();
  if (terrain === undefined) return;
  for (const dir of [TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT]) {
    const [dx, dy] = DIR_OFFSETS[dir];
    const x = site.pos.x + dx;
    const y = site.pos.y + dy;
    if (x < 1 || x > 48 || y < 1 || y > 48) continue;
    if ((terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0) continue;
    const pos = new RoomPosition(x, y, site.pos.roomName);
    if (pos.lookFor(LOOK_CREEPS).length > 0) continue;
    const blocking = pos
      .lookFor(LOOK_STRUCTURES)
      .some((s) => s.structureType !== STRUCTURE_ROAD && s.structureType !== STRUCTURE_CONTAINER && s.structureType !== STRUCTURE_RAMPART);
    if (blocking || pos.lookFor(LOOK_CONSTRUCTION_SITES).length > 0) continue;
    occupant.move(dir);
    return;
  }
}

const DIR_OFFSETS: Record<DirectionConstant, [number, number]> = {
  [TOP]: [0, -1],
  [TOP_RIGHT]: [1, -1],
  [RIGHT]: [1, 0],
  [BOTTOM_RIGHT]: [1, 1],
  [BOTTOM]: [0, 1],
  [BOTTOM_LEFT]: [-1, 1],
  [LEFT]: [-1, 0],
  [TOP_LEFT]: [-1, -1],
};
