// Room-level travel helpers for creeps that work outside their home room.

import { travelTo } from "../utils/movement";

export function onExit(pos: RoomPosition): boolean {
  return pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49;
}

/**
 * Head into `roomName`. Returns true once the creep is inside it and off the exit tiles
 * (range 23 of the centre keeps it from bouncing back through the exit).
 */
export function goToRoom(creep: Creep, roomName: string): boolean {
  if (creep.room.name === roomName && !onExit(creep.pos)) return true;
  travelTo(creep, new RoomPosition(25, 25, roomName), 23);
  return false;
}

export function goHome(creep: Creep): boolean {
  return goToRoom(creep, creep.memory.home);
}

/** Wait at home near storage (or the spawn), out of the traffic. */
export function parkHome(creep: Creep): void {
  if (!goHome(creep)) return;
  const room = Game.rooms[creep.memory.home];
  const anchor = room?.storage ?? room?.find(FIND_MY_SPAWNS)[0];
  if (anchor !== undefined) travelTo(creep, anchor, 4);
}
