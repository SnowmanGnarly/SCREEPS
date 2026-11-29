// Top-level orchestration across all owned rooms and creeps.
// Order: intel → expansion → terminal → market (empire-level) → each owned room → each creep.
// Every step, room and creep runs inside its own try/catch: one bug never halts the empire.

import { runCreep } from "../roles";
import { logError } from "../utils/logger";
import { profile } from "../utils/profiler";
import { creepsOf } from "./creepIndex";
import { runExpansion } from "./ExpansionManager";
import { runIntel } from "./IntelManager";
import { runMarket } from "./MarketManager";
import { runRoom } from "./RoomManager";
import { runTerminals } from "./TerminalManager";

let ownedTick = -1;
let owned: Room[] = [];

/** Rooms with a controller we own, computed once per tick. */
export function ownedRooms(): Room[] {
  if (ownedTick === Game.time) return owned;
  ownedTick = Game.time;
  owned = [];
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (room?.controller?.my) owned.push(room);
  }
  return owned;
}

function empireStep(name: string, fn: () => void): void {
  try {
    profile(name, fn);
  } catch (err) {
    logError(name, err);
  }
}

export function runEmpire(): void {
  empireStep("intel", runIntel);
  empireStep("expansion", runExpansion);
  // Market before terminal balancing: both may run on the same tick and a deal claims its terminal.
  empireStep("market", runMarket);
  empireStep("terminal", runTerminals);

  for (const room of ownedRooms()) {
    try {
      profile(`room:${room.name}`, () => runRoom(room, creepsOf(room.name)));
    } catch (err) {
      logError(`RoomManager ${room.name}`, err);
    }
  }

  for (const name in Game.creeps) {
    const creep = Game.creeps[name];
    if (creep === undefined || creep.spawning) continue;
    const role = creep.memory.role ?? "unknown";
    try {
      profile(`role:${role}`, () => runCreep(creep));
    } catch (err) {
      logError(`creep ${name} [${role}] @ ${creep.room.name} ${creep.pos.x},${creep.pos.y}`, err);
    }
  }
}
