// Upgrader: controller link → controller container → storage/containers → piles → (bootstrap)
// harvest, then upgrade.
//
// With a controller link the upgrader fetches from a tile next to the link that is also within
// upgrade range, and while upgrading there it tops up from the link in the same tick it is about
// to run dry — so it never has to leave the controller.
//
// Boosting (CONFIG.labs.boostUpgraders): while the creep has unboosted WORK parts and more than
// CONFIG.labs.boostMinTicksToLive ticks to live, and the boost lab (LabManager) holds enough
// compound + energy for at least half of them, it walks to the lab and boosts as many parts as the
// lab covers (one visit per creep). Any failure (error, unreachable lab, too long a walk) just
// sends it to work; once ticksToLive drops to the limit it never tries again. The done/give-up
// marker lives in heap, never in Memory.

import { CONFIG } from "../config";
import { claimBoostAction, reserveUpgradeBoost } from "../kernel/LabManager";
import type { XY } from "../kernel/layout";
import { availableEnergy, claimPickup, prioritizesInfrastructure, type RoomState } from "../kernel/roomState";
import { destUnreachable, roomMatrix, travelBlocked, travelTo } from "../utils/movement";
import { count } from "../utils/telemetry";
import { gatherEnergy, hasEnergy, stateOf, updateWorking, upgrade } from "./common";

/** Upgrader name → tick it set off for the boost lab, or GAVE_UP. Heap only. */
const boostTrips = new Map<string, number>();
const GAVE_UP = -1;
/** An upgrader still not at the boost lab after this many ticks gets to work instead. */
const BOOST_WALK_LIMIT = 100;

function unboostedWork(creep: Creep): number {
  let n = 0;
  for (const p of creep.body) if (p.type === WORK && p.boost === undefined) n++;
  return n;
}

/** Drop give-up markers of dead creeps now and then. */
function sweepBoostTrips(): void {
  if (Game.time % 100 !== 0) return;
  for (const name of boostTrips.keys()) if (!(name in Game.creeps)) boostTrips.delete(name);
}

/** True while this tick is spent walking to the boost lab. */
function seekBoost(creep: Creep, state: RoomState): boolean {
  if (!CONFIG.labs.boostUpgraders || creep.spawning) return false;
  const ttl = creep.ticksToLive;
  if (ttl === undefined || ttl <= CONFIG.labs.boostMinTicksToLive) {
    boostTrips.delete(creep.name);
    return false;
  }
  const trip = boostTrips.get(creep.name);
  if (trip === GAVE_UP) return false;
  const parts = unboostedWork(creep);
  if (parts === 0) return false;

  const boost = reserveUpgradeBoost(state, parts);
  if (boost === undefined) {
    boostTrips.delete(creep.name);
    return false;
  }
  const lab = boost.lab;
  if (travelBlocked(creep, lab) || destUnreachable(lab)) return false; // trip clock keeps running

  if (creep.pos.isNearTo(lab)) {
    // The lab acts, not the creep: carry on with normal work this same tick either way. One visit
    // per creep: a partial boost (or an error) isn't retried, another walk costs more than it gains.
    if (!claimBoostAction(lab)) return true; // another creep has this lab's boost intent: wait a tick
    if (lab.boostCreep(creep, boost.parts) === OK) count(creep.memory.home, "bp", boost.parts);
    boostTrips.set(creep.name, GAVE_UP);
    return false;
  }
  if (trip === undefined) boostTrips.set(creep.name, Game.time);
  else if (Game.time - trip > BOOST_WALK_LIMIT) {
    boostTrips.set(creep.name, GAVE_UP);
    return false;
  }
  return travelTo(creep, lab, 1) !== ERR_NO_PATH;
}

interface UpgradeSpots {
  linkId: Id<StructureLink>;
  structures: number;
  sites: number;
  tiles: XY[];
}

/** Per room: walkable tiles next to the controller link and within 3 of the controller. Heap only. */
const upgradeSpots = new Map<string, UpgradeSpots>();

function spotsFor(state: RoomState, link: StructureLink, ctl: StructureController): XY[] {
  const name = state.room.name;
  const cached = upgradeSpots.get(name);
  if (
    cached !== undefined &&
    cached.linkId === link.id &&
    cached.structures === state.structureCount &&
    cached.sites === state.sites.length
  ) {
    return cached.tiles;
  }

  const terrain = state.room.getTerrain();
  const matrix = roomMatrix(state.room);
  const tiles: XY[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const x = link.pos.x + dx;
      const y = link.pos.y + dy;
      if ((dx === 0 && dy === 0) || x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (!ctl.pos.inRangeTo(x, y, 3)) continue;
      if ((terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0 || matrix.get(x, y) >= 255) continue;
      tiles.push({ x, y });
    }
  }
  upgradeSpots.set(name, { linkId: link.id, structures: state.structureCount, sites: state.sites.length, tiles });
  return tiles;
}

/** Nearest link-side upgrade tile with no creep on it. */
function freeSpot(creep: Creep, tiles: readonly XY[]): XY | undefined {
  let best: XY | undefined;
  let bestRange = Infinity;
  for (const t of tiles) {
    const r = creep.pos.getRangeTo(t.x, t.y);
    if (r >= bestRange || creep.room.lookForAt(LOOK_CREEPS, t.x, t.y).length > 0) continue;
    best = t;
    bestRange = r;
  }
  return best;
}

/** Gather from the controller link. False when it has (almost) nothing for us. */
function gatherFromLink(creep: Creep, state: RoomState, link: StructureLink): boolean {
  const free = creep.store.getFreeCapacity(RESOURCE_ENERGY);
  const available = availableEnergy(state, link);
  if (free <= 0 || available < Math.min(CONFIG.economy.withdrawMin, free)) return false;

  // Explicit amount: several upgraders may share the link this tick.
  const amount = Math.min(free, available);
  claimPickup(state, link.id, amount);
  if (creep.pos.isNearTo(link)) {
    creep.withdraw(link, RESOURCE_ENERGY, amount);
    return true;
  }
  const ctl = creep.room.controller;
  const spot = ctl !== undefined ? freeSpot(creep, spotsFor(state, link, ctl)) : undefined;
  if (spot !== undefined) travelTo(creep, new RoomPosition(spot.x, spot.y, creep.room.name), 0);
  else travelTo(creep, link, 1);
  return true;
}

/**
 * Upgrading next to the link: withdraw in the same tick the upgrade is about to empty us
 * (upgradeController + withdraw are allowed together), so the creep never stops working.
 */
function topUp(creep: Creep, state: RoomState, link: StructureLink): void {
  const ctl = creep.room.controller;
  if (ctl === undefined || !ctl.my || !creep.pos.inRangeTo(ctl, 3) || !creep.pos.isNearTo(link)) return;
  const perTick = creep.getActiveBodyparts(WORK) * UPGRADE_CONTROLLER_POWER;
  if (creep.store.getUsedCapacity(RESOURCE_ENERGY) > perTick) return;
  const amount = Math.min(creep.store.getFreeCapacity(RESOURCE_ENERGY), availableEnergy(state, link));
  if (amount <= 0) return;
  claimPickup(state, link.id, amount);
  creep.withdraw(link, RESOURCE_ENERGY, amount);
}

export function runUpgrader(creep: Creep): void {
  const state = stateOf(creep);
  sweepBoostTrips();
  if (prioritizesInfrastructure(state) &&
    (state.room.controller?.ticksToDowngrade ?? 0) > CONFIG.storage.projectDowngradeGuard &&
    Game.time % CONFIG.storage.projectUpgradeInterval !== 0) return;
  if (seekBoost(creep, state)) return;
  const link = state.controllerLink;
  if (!updateWorking(creep)) {
    if (link !== undefined && gatherFromLink(creep, state, link)) return;
    if (gatherEnergy(creep, { preferController: true })) return;
    if (!hasEnergy(creep)) {
      const ctl = creep.room.controller;
      if (ctl !== undefined) travelTo(creep, ctl, 3); // wait where the work is
      return;
    }
    creep.memory.working = true;
  }
  upgrade(creep);
  if (link !== undefined) topUp(creep, state, link);
}
