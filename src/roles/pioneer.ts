// Pioneer: bootstraps a freshly claimed room from a parent room.
//   gather: piles → nearest source
//   spend:  controller about to downgrade → upgrade
//           spawn exists → fill spawn/extensions
//           build sites (spawn first) → upgrade

import { CONFIG } from "../config";
import { getRoomState } from "../kernel/roomState";
import { travelTo } from "../utils/movement";
import { pickSite } from "./builder";
import { bestPile, deliverToSinks, harvestNearest, hasEnergy, takeFrom, updateWorking, upgrade } from "./common";
import { goToRoom, parkHome } from "./travel";

export function runPioneer(creep: Creep): void {
  const target = creep.memory.targetRoom;
  if (target === undefined) {
    parkHome(creep);
    return;
  }
  if (!goToRoom(creep, target)) return;

  const state = getRoomState(creep.room);
  if (!updateWorking(creep)) {
    const pile = bestPile(creep, state);
    if (pile !== undefined) {
      takeFrom(creep, state, pile);
      return;
    }
    if (harvestNearest(creep, state)) return;
    if (!hasEnergy(creep)) return;
    creep.memory.working = true;
  }

  const ctl = creep.room.controller;
  if (ctl?.my === true && (ctl.ticksToDowngrade ?? Infinity) < CONFIG.expansion.downgradeGuard) {
    upgrade(creep);
    return;
  }
  if (state.spawns.length > 0 && deliverToSinks(creep)) return;

  const site = pickSite(creep, state);
  if (site !== undefined) {
    if (creep.pos.inRangeTo(site, 3)) creep.build(site);
    else travelTo(creep, site, 3);
    return;
  }
  upgrade(creep);
}
