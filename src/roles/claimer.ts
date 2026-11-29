// Claimer: walks to the expansion target and claims its controller (attacks another
// player's reservation first). Its job ends with the claim.

import { logInfo, logWarn } from "../utils/logger";
import { travelTo } from "../utils/movement";
import { myUsername } from "../utils/roomName";
import { goToRoom } from "./travel";

export function runClaimer(creep: Creep): void {
  const target = creep.memory.targetRoom;
  if (target === undefined) {
    creep.suicide();
    return;
  }
  if (!goToRoom(creep, target)) return;

  const ctl = creep.room.controller;
  if (ctl === undefined) {
    // Clear the target too: otherwise the parent spawns a fresh 650-energy claimer every time.
    const cleared = Memory.settings?.expansionTarget === target;
    if (cleared) delete Memory.settings?.expansionTarget;
    logWarn(
      `claim:noctl:${target}`,
      `${target} has no controller — expansion target is invalid${cleared ? " and was cleared" : ""}.`,
    );
    creep.suicide();
    return;
  }
  if (ctl.my) {
    creep.suicide();
    return;
  }
  if (!creep.pos.isNearTo(ctl)) {
    travelTo(creep, ctl, 1);
    return;
  }

  const res = ctl.reservation;
  if ((res !== undefined && res.username !== myUsername()) || (ctl.owner !== undefined && !ctl.my)) {
    creep.attackController(ctl);
    return;
  }
  const rc = creep.claimController(ctl);
  if (rc === OK) logInfo(`${target}: controller claimed by ${creep.name}.`);
  else if (rc === ERR_GCL_NOT_ENOUGH) logWarn(`claim:gcl:${target}`, `${target}: claim failed — GCL too low.`);
}
