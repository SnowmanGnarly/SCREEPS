// Dynamic creep body generation.
// Bodies scale to room.energyCapacityAvailable normally, or to room.energyAvailable in
// emergency/recovery mode so a spawn can act immediately with whatever energy is on hand.

export type Body = BodyPartConstant[];

export interface BodySpec {
  /** Unit repeated as many times as energy and the 50-part cap allow. */
  pattern: readonly BodyPartConstant[];
  /** Fixed parts added once, before repeats. */
  prefix?: readonly BodyPartConstant[];
  /** Fixed parts added once, after repeats. */
  suffix?: readonly BodyPartConstant[];
  /** Fewer repeats than this → body is not viable (returns null). Default 1. */
  minRepeats?: number;
  /** Upper cap on repeats. Default: as many as fit. */
  maxRepeats?: number;
}

const MAX_PARTS = 50;

/** Damage hits parts front-to-back: TOUGH absorbs first, HEAL survives longest. */
const PART_ORDER: Record<BodyPartConstant, number> = {
  [TOUGH]: 0,
  [WORK]: 1,
  [CARRY]: 2,
  [ATTACK]: 3,
  [RANGED_ATTACK]: 4,
  [CLAIM]: 5,
  [MOVE]: 6,
  [HEAL]: 7,
};

export function bodyCost(body: readonly BodyPartConstant[]): number {
  let cost = 0;
  for (const part of body) cost += BODYPART_COST[part];
  return cost;
}

export function buildBody(spec: BodySpec, energy: number): Body | null {
  const prefix = spec.prefix ?? [];
  const suffix = spec.suffix ?? [];
  const minRepeats = spec.minRepeats ?? 1;
  const fixedCost = bodyCost(prefix) + bodyCost(suffix);
  const fixedLen = prefix.length + suffix.length;
  const unitCost = bodyCost(spec.pattern);
  const unitLen = spec.pattern.length;
  if (unitLen === 0 || unitCost === 0) return null;

  const byEnergy = Math.floor((energy - fixedCost) / unitCost);
  const byParts = Math.floor((MAX_PARTS - fixedLen) / unitLen);
  const repeats = Math.min(byEnergy, byParts, spec.maxRepeats ?? Infinity);
  if (repeats < minRepeats) return null;

  const body: Body = [...prefix];
  for (let i = 0; i < repeats; i++) body.push(...spec.pattern);
  body.push(...suffix);
  body.sort((a, b) => PART_ORDER[a] - PART_ORDER[b]);
  return body;
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

export type BodyKind =
  | "worker"
  | "hauler"
  | "haulerOffroad"
  | "upgrader"
  | "staticHarvester"
  | "emergency"
  | "scout"
  | "claimer"
  | "reserver"
  | "remoteHarvester"
  | "remoteHauler"
  | "linkHarvester"
  | "mineralHarvester"
  | "defenderMelee"
  | "defenderRanged";

export const BODY_SPECS: Record<BodyKind, BodySpec> = {
  /** General purpose (mobile harvest, build, repair). 200 per unit. */
  worker: { pattern: [WORK, CARRY, MOVE], maxRepeats: 8 },
  /** Road-assumed hauler: 2 CARRY : 1 MOVE. 150 per unit, 100 capacity per unit. */
  hauler: { pattern: [CARRY, CARRY, MOVE], maxRepeats: 10 },
  /** Roadless hauler: 1 CARRY : 1 MOVE keeps full speed on plains when loaded. 100 per unit. */
  haulerOffroad: { pattern: [CARRY, MOVE], maxRepeats: 12 },
  /** Container/link-fed upgrader: WORK-heavy, one CARRY. */
  upgrader: { prefix: [CARRY], pattern: [WORK, WORK, MOVE], maxRepeats: 5 },
  /** Static container miner: 5 WORK fully drains a 3000-energy source. 550 for the full body. */
  staticHarvester: { prefix: [MOVE], pattern: [WORK], minRepeats: 2, maxRepeats: 5 },
  /** Recovery creep: exactly the minimum viable worker. */
  emergency: { pattern: [WORK, CARRY, MOVE], maxRepeats: 1 },
  scout: { pattern: [MOVE], maxRepeats: 1 },
  claimer: { pattern: [CLAIM, MOVE], maxRepeats: 1 },
  /** Reserver: 2 CLAIM keeps reservation climbing. */
  reserver: { pattern: [CLAIM, MOVE], maxRepeats: 2 },
  /** Remote miner: 6 WORK (12/tick > 10/tick regen) + 1 CARRY to build/repair its own container. 800. */
  remoteHarvester: { prefix: [CARRY], pattern: [WORK, WORK, MOVE], maxRepeats: 3 },
  /** Remote hauler: roadless 1:1 so it keeps full speed loaded. Repeats sized by trip length. */
  remoteHauler: { pattern: [CARRY, MOVE], minRepeats: 2, maxRepeats: 16 },
  /** Static miner next to a source link: 5 WORK plus one CARRY to hand energy to the link. 650. */
  linkHarvester: { prefix: [CARRY, MOVE], pattern: [WORK], minRepeats: 2, maxRepeats: 5 },
  /** Mineral miner: WORK-heavy, carries its own haul to the terminal. 300 per unit. */
  mineralHarvester: { pattern: [WORK, WORK, CARRY, MOVE], maxRepeats: 8 },
  /**
   * Melee rampart defender: 140 per unit (half speed off-road, fine for rampart duty). At least 4
   * units (560 energy) — never a 1–2 part defender trickled into an attacking squad.
   */
  defenderMelee: { pattern: [TOUGH, ATTACK, MOVE], minRepeats: 4, maxRepeats: 16 },
  /** Ranged rampart defender: 200 per unit, full speed. At least 3 units (600 energy). */
  defenderRanged: { pattern: [RANGED_ATTACK, MOVE], minRepeats: 3, maxRepeats: 25 },
};

export interface BodyOptions {
  /** Size to energy on hand right now instead of full capacity (recovery mode). */
  emergency?: boolean;
  /** Explicit budget when previous spawns have already reserved some energy this tick. */
  energy?: number;
  /** Further cap repeats below the preset's own cap. */
  maxRepeats?: number;
}

/** Energy to design a body around. */
export function energyBudget(room: Room, emergency = false): number {
  return emergency ? room.energyAvailable : room.energyCapacityAvailable;
}

/**
 * Best body of `kind` for this room, or null if even the minimum isn't affordable.
 * The "emergency" kind always sizes to energy on hand (capped at 300).
 */
export function bodyFor(kind: BodyKind, room: Room, opts: BodyOptions = {}): Body | null {
  const base = BODY_SPECS[kind];
  const spec: BodySpec =
    opts.maxRepeats === undefined
      ? base
      : { ...base, maxRepeats: Math.min(base.maxRepeats ?? Infinity, opts.maxRepeats) };

  if (kind === "emergency") return buildBody(spec, Math.min(room.energyAvailable, 300));
  return buildBody(spec, opts.energy ?? energyBudget(room, opts.emergency === true));
}
