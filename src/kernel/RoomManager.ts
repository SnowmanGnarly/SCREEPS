// Per-room orchestration: static heap cache → defense → links → labs → remote selection →
// spawning → construction.
// Each step has its own try/catch (and profiler bucket) so a bug in one never blocks the others;
// defense runs first so towers and safe mode act even if a later step throws.

import { roomStatic } from "../utils/heap";
import { logError } from "../utils/logger";
import { profile } from "../utils/profiler";
import { runConstruction } from "./ConstructionManager";
import type { RoomCreeps } from "./creepIndex";
import { runDefense } from "./DefenseManager";
import { runEndgame } from "./EndgameManager";
import { runLabs } from "./LabManager";
import { runLinks } from "./LinkManager";
import { refreshRemotes } from "./RemoteManager";
import { getRoomState } from "./roomState";
import { runSpawns } from "./SpawnManager";

function step(room: Room, name: string, fn: () => void): void {
  try {
    profile(name, fn);
  } catch (err) {
    logError(`${name} ${room.name}`, err);
  }
}

export function runRoom(room: Room, creeps: RoomCreeps | undefined): void {
  roomStatic(room);
  step(room, "defense", () => runDefense(room));
  step(room, "links", () => runLinks(room));
  step(room, "labs", () => runLabs(room));
  step(room, "endgame", () => runEndgame(room));
  step(room, "remote", () => refreshRemotes(getRoomState(room), creeps)); // before spawn: fresh remote list
  step(room, "spawn", () => runSpawns(room, creeps));
  step(room, "construction", () => runConstruction(room));
}
