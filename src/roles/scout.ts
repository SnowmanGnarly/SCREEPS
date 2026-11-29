// Scout: visits stale or unseen rooms near home. Intel is recorded by IntelManager on the
// tick the scout enters a room, so arriving is the whole job — then it picks the next room.

import { scoutTargets } from "../kernel/IntelManager";
import { goToRoom, parkHome } from "./travel";

export function runScout(creep: Creep): void {
  let target = creep.memory.targetRoom;
  const targets = scoutTargets(creep.memory.home);

  if (target === undefined || creep.room.name === target || !targets.includes(target)) {
    target = targets.find((r) => r !== creep.room.name);
    if (target === undefined) delete creep.memory.targetRoom;
    else creep.memory.targetRoom = target;
  }

  if (target === undefined) parkHome(creep);
  else goToRoom(creep, target);
}
