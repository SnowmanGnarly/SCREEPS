// Global type augmentations. Keep Memory shapes LEAN: ids, role names, booleans, small counters only.

type RoleName =
  | "harvester"
  | "hauler"
  | "upgrader"
  | "builder"
  | "repairer"
  | "defender"
  | "scout"
  | "claimer"
  | "reserver"
  | "remoteHarvester"
  | "remoteHauler"
  | "pioneer"
  | "mineralHarvester";

interface CreepMemory {
  role: RoleName;
  /** Room that owns/spawned this creep. */
  home: string;
  /** State-machine flag: true = spending energy, false = gathering. */
  working?: boolean;
  /** Harvester: the source this creep is assigned to. */
  sourceId?: Id<Source>;
  /** Builder: current build or repair job (construction site or structure id). */
  targetId?: Id<ConstructionSite> | Id<Structure>;
  /** Scout / remote / expansion creeps: the room this creep works in. */
  targetRoom?: string;
}

/** Room intel (written by IntelManager). Primitives only — persists across global resets. */
interface RoomMemory {
  /** Game.time the room was last visible. */
  lastSeen?: number;
  /** Controller owner username. */
  owner?: string;
  /** Controller reservation username. */
  reserver?: string;
  sourceCount?: number;
  /** Armed hostile creeps (ATTACK / RANGED_ATTACK) when last seen. */
  hostileCount?: number;
  invaderCore?: boolean;
  /** Pathing and remote mining skip this room until this tick. */
  avoidUntil?: number;
}

interface BotSettings {
  /** Overrides CONFIG.hud.enabled when set. Toggle in console: hud() */
  hud?: boolean;
  /** Overrides CONFIG.cpu.report when set. Toggle in console: cpuReport() */
  cpuReport?: boolean;
  /** Room to claim next. Set in console: claimRoom("W1N1"); clear: claimRoom(null) */
  expansionTarget?: string;
}

interface Memory {
  settings?: BotSettings;
}

/** Engine-internal parsed Memory object (used by the memory-parse cache). */
interface RawMemory {
  _parsed?: Memory;
}

// Console commands registered on the global object.
declare var hud: (on?: boolean) => string;
declare var cpu: () => string;
declare var labs: (room?: string) => string;
declare var scoutClaims: () => string;
declare var stats: (roomOrWindows?: string | number, windows?: number) => string;
declare var cpuReport: (on?: boolean) => string;
declare var claimRoom: (room?: string | null) => string;
