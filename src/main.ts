// Tick entry point.
// Order: memory load → GC → empire (rooms, then creeps) → HUD → profiler fold → report.

import { CONFIG } from "./config";
import { creepsOf } from "./kernel/creepIndex";
import { ownedRooms, runEmpire } from "./kernel/EmpireManager";
import { resetRemoteReturn, sweepRemoteHauling } from "./kernel/remoteHauling";
import { registerConsoleCommands } from "./utils/console";
import { getHeap } from "./utils/heap";
import { drawHud, hudEnabled } from "./utils/hud";
import { logError } from "./utils/logger";
import { loadMemory } from "./utils/memoryCache";
import { forgetTravel } from "./utils/movement";
import { endTick, profile, report, startTick } from "./utils/profiler";
import { telemetryEndTick, telemetryStartTick } from "./utils/telemetry";

registerConsoleCommands();

function guarded(name: string, fn: () => void): void {
  try {
    profile(name, fn);
  } catch (err) {
    logError(name, err);
  }
}

/** Remove Memory (and heap path cache) for creeps that no longer exist. */
function cleanupMemory(): void {
  for (const name in Memory.creeps) {
    if (!(name in Game.creeps)) {
      delete Memory.creeps[name];
      forgetTravel(name);
      resetRemoteReturn(name);
    }
  }
}

function drawHuds(): void {
  for (const room of ownedRooms()) {
    try {
      drawHud(room, creepsOf(room.name));
    } catch (err) {
      logError(`HUD ${room.name}`, err);
    }
  }
}

export const loop = (): void => {
  startTick();

  guarded("memory", () => {
    if (CONFIG.memoryParseCache) loadMemory();
    else void Memory.creeps;
  });
  getHeap(); // detects a global reset and rebuilds heap lazily
  // Last tick's events into the open window; closes / flushes it on a window boundary.
  guarded("telemetry", telemetryStartTick);

  guarded("memory.gc", cleanupMemory);
  sweepRemoteHauling();
  guarded("empire", runEmpire);
  if (hudEnabled()) guarded("hud", drawHuds);

  if (CONFIG.cpu.generatePixels && Game.cpu.bucket >= 10000) {
    try {
      Game.cpu.generatePixel();
    } catch (err) {
      logError("pixel", err);
    }
  }

  guarded("telemetry", () => telemetryEndTick(Game.cpu.getUsed()));
  endTick();

  const interval = CONFIG.cpu.reportInterval;
  if (interval > 0 && Game.time % interval === 0 && (Memory.settings?.cpuReport ?? CONFIG.cpu.report)) {
    console.log(report());
  }
};
