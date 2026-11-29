// Remote hauler: remote piles / containers → home storage (falls back to the normal home
// delivery chain when storage is full or missing). Avoided remote → drop off and wait at home.

import { CONFIG } from "../config";
import { isAvoided } from "../kernel/IntelManager";
import { recordRemoteReturn, resetRemoteReturn } from "../kernel/remoteHauling";
import { availableEnergy, freeCapacity, getRoomState } from "../kernel/roomState";
import { destUnreachable, travelBlocked, travelTo } from "../utils/movement";
import { count } from "../utils/telemetry";
import { bestPile, deliverToSinks, giveTo, hasEnergy, takeFrom, updateWorking } from "./common";
import { goHome, goToRoom, onExit, parkHome } from "./travel";

function deliverHome(creep: Creep): void {
  const homeName = creep.memory.home;
  const storage = Game.rooms[homeName]?.storage;
  // Still on the way, or just arrived on a home exit tile: keep walking. A creep left standing on
  // an exit tile (storage and every sink full, or a backed-off path) is put back through the exit
  // by the engine and bounces between the two rooms.
  if (creep.room.name !== homeName || onExit(creep.pos)) {
    if (storage === undefined || travelTo(creep, storage, 1) === ERR_NO_PATH) goHome(creep);
    return;
  }
  const state = getRoomState(creep.room);
  if (storage !== undefined && freeCapacity(state, storage) > 0 && !travelBlocked(creep, storage) && !destUnreachable(storage)) {
    giveTo(creep, state, storage);
  } else {
    deliverToSinks(creep, { storage: true, upgraders: true });
  }
}

/** In the remote room: grab the best pile or the fullest container. False if nothing worth taking. */
function gatherRemote(creep: Creep): boolean {
  const state = getRoomState(creep.room);
  const pile = bestPile(creep, state);
  if (pile !== undefined) {
    takeFrom(creep, state, pile);
    return true;
  }
  let fullest: StructureContainer | undefined;
  let most = CONFIG.economy.withdrawMin - 1;
  for (const c of state.containers) {
    if (travelBlocked(creep, c) || destUnreachable(c)) continue;
    const e = availableEnergy(state, c);
    if (e > most) {
      fullest = c;
      most = e;
    }
  }
  if (fullest === undefined) {
    // Nothing ready: wait by a container (or a source) so the next load is close.
    const wait = state.containers[0] ?? state.sources[0];
    if (wait !== undefined) travelTo(creep, wait, 2);
    return false;
  }
  takeFrom(creep, state, fullest);
  return true;
}

export function runRemoteHauler(creep: Creep): void {
  const target = creep.memory.targetRoom;
  let working = updateWorking(creep);

  if (target === undefined || isAvoided(target)) {
    resetRemoteReturn(creep.name);
    if (hasEnergy(creep)) deliverHome(creep);
    else parkHome(creep);
    return;
  }

  if (!working) {
    resetRemoteReturn(creep.name);
    if (!goToRoom(creep, target)) return; // also steps off the exit tile it arrived on
    if (gatherRemote(creep)) return;
    // Half full and nothing else to grab: head home with what we have.
    if (creep.store.getUsedCapacity(RESOURCE_ENERGY) >= creep.store.getCapacity(RESOURCE_ENERGY) / 2) {
      creep.memory.working = true;
      working = true;
    } else {
      return;
    }
  }
  if (working) {
    const duration = recordRemoteReturn(creep, target);
    if (duration !== undefined) {
      count(creep.memory.home, "rt", duration);
      count(creep.memory.home, "rn");
    }
    deliverHome(creep);
  }
}
