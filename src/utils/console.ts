// Console commands. Registered once per global (re-registered automatically after a reset).

import { CONFIG } from "../config";
import { expansionCandidates, expansionTarget, isDone, ownedRoomCount } from "../kernel/ExpansionManager";
import { labStatus } from "../kernel/LabManager";
import { sameZone } from "../kernel/IntelManager";
import { hudEnabled } from "./hud";
import { report } from "./profiler";
import { statsReport } from "./telemetry";
import { isControllerRoom, isValidRoomName } from "./roomName";

function settings(): BotSettings {
  return (Memory.settings ??= {});
}

/** "w1n2 " → "W1N2"; anything that isn't a room name once upper-cased is returned trimmed. */
function normalizeRoom(input: string): string {
  const trimmed = input.trim();
  const upper = trimmed.toUpperCase();
  return isValidRoomName(upper) ? upper : trimmed;
}

/** Why `room` can't be an expansion target, or undefined when it can. */
function claimProblem(room: string): string | undefined {
  if (!isValidRoomName(room)) return `"${room}" is not a room name (e.g. W1N1).`;
  if (!isControllerRoom(room)) {
    return `${room} has no controller (highway, Source Keeper room or sector centre) — it can't be claimed.`;
  }
  const owned: string[] = [];
  for (const name in Game.rooms) if (Game.rooms[name]?.controller?.my === true) owned.push(name);
  let reachable: boolean;
  try {
    reachable = owned.length === 0 || owned.some((home) => sameZone(room, home));
  } catch {
    reachable = false; // getRoomStatus throws for rooms outside the world
  }
  if (!reachable) return `${room} is closed or in another novice/respawn zone than your rooms — a claimer can't reach it.`;
  if (isDone(room)) return `${room} is already yours with its own spawn — nothing to expand.`;
  return undefined;
}

export function registerConsoleCommands(): void {
  global.hud = (on?: boolean): string => {
    const value = on ?? !hudEnabled();
    settings().hud = value;
    return `HUD ${value ? "on" : "off"}`;
  };

  global.cpu = (): string => report();

  global.labs = (roomName?: string): string => {
    const selected = roomName === undefined ? undefined : normalizeRoom(roomName);
    const lines: string[] = [];
    for (const room of Object.values(Game.rooms)) {
      if (room.controller?.my !== true || (selected !== undefined && room.name !== selected)) continue;
      const status = labStatus(room.name);
      if (status === undefined) continue;
      const inputs = status.inputs.map((i) => `${i.resource} ${i.amount}`).join(", ");
      const stock = (["H", "O", "U", "L", "K", "Z", "X"] as const).map((r) => {
        const amount = (room.storage?.store.getUsedCapacity(r) ?? 0) + (room.terminal?.store.getUsedCapacity(r) ?? 0);
        return amount > 0 ? `${r} ${amount}` : "";
      }).filter(Boolean).join(", ");
      lines.push(`${room.name} | ${status.labs} labs | ${status.product ?? "idle"} | ${status.idle ?? `${status.reacting} reacting`}`
        + (inputs ? ` | inputs ${inputs}` : "") + ` | base stock ${stock || "empty"}`);
    }
    return lines.length > 0 ? `<pre>${lines.join("\n")}</pre>` : "No RCL 6+ lab status for that selection.";
  };

  global.scoutClaims = (): string => {
    const candidates = expansionCandidates().slice(0, 8);
    if (candidates.length === 0) return "No freshly scouted claim candidates with an eligible parent.";
    return `<pre>${candidates.map((c) => `${c.target} | ${c.sources} sources | ${c.rooms} rooms from ${c.parent}`).join("\n")}</pre>`;
  };

  /**
   * stats() → last 3 telemetry windows for every room; stats(10) → 10 windows, every room;
   * stats("W1N1") / stats("W1N1", 24) → one room. A window count that isn't a positive number → 3.
   */
  global.stats = (roomOrWindows?: string | number, windows?: number): string => {
    const byCount = typeof roomOrWindows === "number";
    const room = typeof roomOrWindows === "string" ? normalizeRoom(roomOrWindows) : undefined;
    const n = byCount ? roomOrWindows : windows;
    const count = typeof n === "number" && Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
    return statsReport(room === "" ? undefined : room, count);
  };

  global.cpuReport = (on?: boolean): string => {
    const value = on ?? !(Memory.settings?.cpuReport ?? CONFIG.cpu.report);
    settings().cpuReport = value;
    return `CPU report every ${CONFIG.cpu.reportInterval} ticks: ${value ? "on" : "off"}`;
  };

  /**
   * claimRoom("W1N1") sets the expansion target (case and spaces are forgiven), claimRoom(null)
   * clears it, claimRoom() shows it. Rooms without a controller, unreachable rooms and rooms that
   * are already self-sustaining are refused without touching Memory.
   */
  global.claimRoom = (input?: string | null): string => {
    if (input === undefined) {
      const t = expansionTarget();
      return t === undefined ? "No expansion target. Set one with claimRoom(\"W1N1\")." : `Expansion target: ${t}`;
    }
    if (input === null || (typeof input === "string" && input.trim() === "")) {
      delete settings().expansionTarget;
      return "Expansion target cleared.";
    }
    if (typeof input !== "string") return `claimRoom expects a room name like "W1N1" (or null to clear).`;
    const room = normalizeRoom(input);
    const problem = claimProblem(room);
    if (problem !== undefined) return problem;
    settings().expansionTarget = room;
    const owned = ownedRoomCount();
    const gcl = Game.gcl.level;
    const gate = gcl > owned ? "GCL allows it" : `waiting for GCL (level ${gcl}, you own ${owned} room${owned === 1 ? "" : "s"})`;
    return `Expansion target set to ${room}: ${gate}. The parent room is the nearest RCL 4+ room with ≥${CONFIG.expansion.minStorage / 1000}k storage — see the HUD "expand:" line.`;
  };
}
