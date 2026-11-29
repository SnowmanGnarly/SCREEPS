// Reserver: keeps a remote controller reserved for us (attacks another player's reservation).

import { isAvoided } from "../kernel/IntelManager";
import { travelTo } from "../utils/movement";
import { myUsername } from "../utils/roomName";
import { goToRoom, parkHome } from "./travel";

export function runReserver(creep: Creep): void {
  const target = creep.memory.targetRoom;
  if (target === undefined || isAvoided(target)) {
    parkHome(creep);
    return;
  }
  if (!goToRoom(creep, target)) return; // also steps off the exit tile it arrived on
  const ctl = creep.room.controller;
  if (ctl === undefined) return;
  if (!creep.pos.isNearTo(ctl)) {
    travelTo(creep, ctl, 1);
    return;
  }
  const res = ctl.reservation;
  if (res !== undefined && res.username !== myUsername()) creep.attackController(ctl);
  else creep.reserveController(ctl);
}
