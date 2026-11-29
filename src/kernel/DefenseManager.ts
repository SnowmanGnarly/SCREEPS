// Tower control + automatic safe mode. Runs every tick for every owned room.
//
// Tower priority (all ready towers act together):
//   1. Focus-fire the hostile we can actually hurt: healers first, then attackers/dismantlers,
//      then anything else. "Can hurt" = tower damage after range falloff and boosted TOUGH,
//      minus the healing every hostile healer in range could put on that target. Targets we
//      can't out-damage are held, not shot (avoids tower-drain).
//   2. Heal damaged friendly creeps.
//   3. Repair: save ramparts about to decay, repair essentials, then maintain defenses.
//      Healthy rooms reinforce toward the RCL targets. Lower reserves get a slower baseline.
// Safe mode fires when a dangerous hostile is hitting (or sitting next to) the spawn, storage,
// towers or controller and the towers can't beat it, or a core structure drops below 50% with a
// dangerous hostile within breach range of it.
//
// Defenders (Phase 7, spawn demand below): requested while armed hostiles are in the room and the
// towers can't kill them within defenderThreshold ticks; count scales with the hostiles' combat
// power. The per-tick combat picture (hostile vs defender power) is shared with roles/defender.

import { CONFIG } from "../config";
import { eventLog } from "../utils/eventLog";
import { noteHostileTick } from "../utils/telemetry";
import { type Body, type BodyKind, bodyFor } from "../utils/bodyBuilder";
import { canFight, isArmed, isDangerous } from "../utils/combat";
import { logError, logWarn } from "../utils/logger";
import { creepsOf, type RoomCreeps } from "./creepIndex";
import { isExitFortification } from "./FortifyPlanner";
import { getRoomState, isEssentialRepair, prioritizesInfrastructure, reserveOk, type RoomState, storageEnergy } from "./roomState";
import { countsTowardTarget, roleList, type SpawnRequest, weight } from "./spawnTypes";

export type ThreatLevel = "clear" | "passive" | "hostile" | "overwhelmed";
export type TowerAction = "attack" | "heal" | "repair" | "hold" | "idle";

export interface DefenseStatus {
  tick: number;
  threat: ThreatLevel;
  hostiles: number;
  healers: number;
  towers: number;
  towerEnergy: number;
  action: TowerAction;
  /** Short description of the current target (creep or structure). */
  target?: string;
  /** Where the towers are firing / healing / repairing, for the HUD marker. */
  targetPos?: { x: number; y: number };
  /** Ticks of safe mode left, when active. */
  safeMode?: number;
  /** Our defenders in the room (Phase 7). */
  defenders?: number;
}

/** Last tick's status per room, for the HUD. Heap only. */
const statuses = new Map<string, DefenseStatus>();

export function defenseStatus(roomName: string): DefenseStatus | undefined {
  const s = statuses.get(roomName);
  return s !== undefined && Game.time - s.tick <= 1 ? s : undefined;
}

// ---------------------------------------------------------------------------
// Combat math
// ---------------------------------------------------------------------------

/** Tower attack/heal/repair power after distance falloff. */
export function towerPower(base: number, range: number): number {
  if (range <= TOWER_OPTIMAL_RANGE) return base;
  const r = Math.min(range, TOWER_FALLOFF_RANGE);
  return base * (1 - (TOWER_FALLOFF * (r - TOWER_OPTIMAL_RANGE)) / (TOWER_FALLOFF_RANGE - TOWER_OPTIMAL_RANGE));
}

function boostMultiplier(part: BodyPartDefinition, action: string): number {
  if (part.boost === undefined) return 1;
  const table = BOOSTS[part.type] as Record<string, Record<string, number> | undefined> | undefined;
  return table?.[part.boost]?.[action] ?? 1;
}

/** Hit points actually removed by `raw` damage, accounting for boosted TOUGH parts absorbing first. */
function effectiveDamage(target: Creep, raw: number): number {
  let remaining = raw;
  let dealt = 0;
  for (const part of target.body) {
    if (remaining <= 0) break;
    if (part.hits <= 0) continue;
    const mult = part.type === TOUGH ? boostMultiplier(part, "damage") : 1;
    const absorbed = Math.min(part.hits, remaining * mult);
    dealt += absorbed;
    remaining -= absorbed / mult;
  }
  return dealt;
}

interface Healer {
  creep: Creep;
  /** Boost-weighted count of live HEAL parts. */
  power: number;
}

function healPower(c: Creep): number {
  let p = 0;
  for (const part of c.body) if (part.type === HEAL && part.hits > 0) p += boostMultiplier(part, "heal");
  return p;
}

/** Worst case: every hostile healer in range spends its heal on this target. */
function healOn(target: Creep, healers: readonly Healer[]): number {
  let heal = 0;
  for (const h of healers) {
    const r = h.creep.pos.getRangeTo(target);
    if (r <= 1) heal += h.power * HEAL_POWER;
    else if (r <= 3) heal += h.power * RANGED_HEAL_POWER;
  }
  return heal;
}

function tierOf(c: Creep): number {
  if (c.getActiveBodyparts(HEAL) > 0) return 0;
  return canFight(c) ? 1 : 2;
}

interface Assessment {
  creep: Creep;
  /** 0 = healer, 1 = attacker/dismantler, 2 = other. Lower shoots first. */
  tier: number;
  /** Net hit points our towers remove per tick after enemy healing. */
  net: number;
  dangerous: boolean;
}

function assess(hostiles: readonly Creep[], towers: readonly StructureTower[]): Assessment[] {
  const healers: Healer[] = [];
  for (const h of hostiles) {
    const power = healPower(h);
    if (power > 0) healers.push({ creep: h, power });
  }
  return hostiles.map((creep) => {
    let raw = 0;
    for (const t of towers) raw += towerPower(TOWER_POWER_ATTACK, t.pos.getRangeTo(creep));
    const net = effectiveDamage(creep, raw) - healOn(creep, healers);
    return { creep, tier: tierOf(creep), net, dangerous: isDangerous(creep) };
  });
}

function pickTarget(list: readonly Assessment[]): Assessment | undefined {
  let best: Assessment | undefined;
  let bestScore = -Infinity;
  for (const a of list) {
    if (a.net <= 0) continue;
    const score = a.net / Math.max(1, a.creep.hits); // fraction of its HP removed per tick
    if (best === undefined || a.tier < best.tier || (a.tier === best.tier && score > bestScore)) {
      best = a;
      bestScore = score;
    }
  }
  return best;
}

/** Hit points `c` can still take, with boosted TOUGH parts counted at their damage reduction. */
export function effectiveHits(c: Creep): number {
  let hp = 0;
  for (const part of c.body) {
    if (part.hits <= 0) continue;
    hp += part.type === TOUGH ? part.hits / boostMultiplier(part, "damage") : part.hits;
  }
  return hp;
}

/** Boost-aware damage + healing per tick of a creep's live ATTACK, RANGED_ATTACK and HEAL parts. */
export function combatPower(c: Creep): number {
  let p = 0;
  for (const part of c.body) {
    if (part.hits <= 0) continue;
    if (part.type === ATTACK) p += ATTACK_POWER * boostMultiplier(part, "attack");
    else if (part.type === RANGED_ATTACK) p += RANGED_ATTACK_POWER * boostMultiplier(part, "rangedAttack");
    else if (part.type === HEAL) p += HEAL_POWER * boostMultiplier(part, "heal");
  }
  return p;
}

// ---------------------------------------------------------------------------
// Defenders (Phase 7)
// ---------------------------------------------------------------------------

const SOURCE_KEEPER = "Source Keeper";

/** Per-tick view of a fight in one room, shared by defender demand and roles/defender. Heap only. */
export interface CombatPicture {
  tick: number;
  /** Hostiles defenders shoot at (allies and Source Keepers excluded). */
  targets: Creep[];
  /** ...of which armed (ATTACK / RANGED_ATTACK). */
  armed: Creep[];
  /** Sum of combatPower over `targets` (healers included). */
  hostilePower: number;
  /** Our defenders in the room (not spawning). */
  defenders: Creep[];
  defenderPower: number;
  /**
   * Armed hostiles at least as strong as our defenders here: defenders must not step off a
   * rampart into their reach. Its complement ("we out-power them") allows fighting in the open.
   */
  larger: boolean;
}

const pictures = new Map<string, CombatPicture>();

export function combatPicture(state: RoomState): CombatPicture {
  const name = state.room.name;
  const cached = pictures.get(name);
  if (cached !== undefined && cached.tick === Game.time) return cached;

  const targets = state.hostiles.filter((h) => h.owner.username !== SOURCE_KEEPER);
  const armed = targets.filter(isArmed);
  let hostilePower = 0;
  for (const h of targets) hostilePower += combatPower(h);
  const defenders =
    targets.length === 0 ? [] : state.room.find(FIND_MY_CREEPS).filter((c) => c.memory.role === "defender" && !c.spawning);
  let defenderPower = 0;
  for (const d of defenders) defenderPower += combatPower(d);

  const picture: CombatPicture = {
    tick: Game.time,
    targets,
    armed,
    hostilePower,
    defenders,
    defenderPower,
    larger: armed.length > 0 && hostilePower >= defenderPower,
  };
  pictures.set(name, picture);
  if (pictures.size > 50) {
    for (const [n, p] of pictures) if (p.tick !== Game.time) pictures.delete(n);
  }
  return picture;
}

/** Unboosted damage per tick of a planned body. */
function bodyPower(body: Body): number {
  let p = 0;
  for (const part of body) {
    if (part === ATTACK) p += ATTACK_POWER;
    else if (part === RANGED_ATTACK) p += RANGED_ATTACK_POWER;
  }
  return p;
}

/**
 * Melee when every armed hostile is melee-only and at least one is next to our structures or
 * exit walls (it has to come to us, and melee hits 3× harder per part); ranged otherwise.
 */
function defenderKind(picture: CombatPicture): BodyKind {
  if (picture.armed.some((h) => h.getActiveBodyparts(RANGED_ATTACK) > 0)) return "defenderRanged";
  const atOurWalls = picture.armed.some(
    (h) =>
      h.pos.findInRange(FIND_STRUCTURES, 1, {
        filter: (s) => (s as OwnedStructure).my === true || isExitFortification(s),
      }).length > 0,
  );
  return atOurWalls ? "defenderMelee" : "defenderRanged";
}

const wantedCache = new Map<string, { tick: number; wanted: boolean }>();

/**
 * True while armed hostiles are in the room and the towers can't clear them within
 * CONFIG.defense.defenderThreshold ticks: no tower is ready, enemy healing out-heals the towers on
 * an armed hostile (net ≤ 0), or the kill times of everything the towers will shoot add up past
 * the threshold (towers focus one target at a time). Cached per tick; LabManager's combat alert
 * uses it too.
 */
export function defendersWanted(state: RoomState): boolean {
  const name = state.room.name;
  const cached = wantedCache.get(name);
  if (cached !== undefined && cached.tick === Game.time) return cached.wanted;
  let wanted = false;
  if (state.hostiles.length > 0) {
    const picture = combatPicture(state);
    if (picture.armed.length > 0) {
      const ready = state.towers.filter((t) => t.store.getUsedCapacity(RESOURCE_ENERGY) >= TOWER_ENERGY_COST);
      if (ready.length === 0) {
        wanted = true;
      } else {
        let ticks = 0;
        for (const a of assess(picture.targets, ready)) {
          const armed = isArmed(a.creep);
          if (!armed && !a.dangerous) continue;
          if (a.net <= 0) {
            if (armed) {
              wanted = true;
              break;
            }
            continue; // a harmless healer the towers can't hurt: no reason for defenders
          }
          ticks += a.creep.hits / a.net;
        }
        if (ticks > CONFIG.defense.defenderThreshold) wanted = true;
      }
    }
  }
  wantedCache.set(name, { tick: Game.time, wanted });
  if (wantedCache.size > 30) for (const [n, c] of wantedCache) if (c.tick !== Game.time) wantedCache.delete(n);
  return wanted;
}

/**
 * Spawn demand (SpawnManager EXTRA_DEMAND "defense"): defenders while defendersWanted() — armed
 * hostiles the towers can't clear within CONFIG.defense.defenderThreshold ticks.
 * Count = hostile combat power / one defender's power, 1..maxDefenders. Never urgent: a room that
 * can't build the minimum viable defender gets no request at all (a null body would stall the
 * queue), and an unaffordable one just waits for energy.
 */
export function defenderRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  const cfg = CONFIG.defense;
  if (state.rcl === 0 || cfg.maxDefenders <= 0 || state.hostiles.length === 0) return [];
  const picture = combatPicture(state);
  if (picture.armed.length === 0 || !defendersWanted(state)) return [];

  let kind = defenderKind(picture);
  let body = bodyFor(kind, state.room);
  if (body === null) {
    kind = kind === "defenderRanged" ? "defenderMelee" : "defenderRanged";
    body = bodyFor(kind, state.room);
  }
  if (body === null) return [];

  const wanted = Math.min(cfg.maxDefenders, Math.max(1, Math.ceil(picture.hostilePower / Math.max(1, bodyPower(body)))));
  const live = roleList(creeps, "defender").filter((c) => countsTowardTarget(c)).length;
  const out: SpawnRequest[] = [];
  for (let n = live; n < wanted; n++) {
    out.push({ role: "defender", priority: weight(90, 85, n), kind, memory: { role: "defender", home: state.room.name } });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Healing + repair
// ---------------------------------------------------------------------------

function healFriendlies(room: Room, towers: readonly StructureTower[]): string | undefined {
  const hurt = room.find(FIND_MY_CREEPS).filter((c) => c.hits < c.hitsMax);
  if (hurt.length === 0) return undefined;
  const deficit = new Map<Creep, number>();
  for (const c of hurt) deficit.set(c, c.hitsMax - c.hits);
  let first: string | undefined;
  for (const t of towers) {
    let best: Creep | undefined;
    let most = 0;
    for (const [c, d] of deficit) {
      if (d > most) {
        best = c;
        most = d;
      }
    }
    if (best === undefined) break;
    t.heal(best);
    deficit.set(best, most - towerPower(TOWER_POWER_HEAL, t.pos.getRangeTo(best)));
    first ??= best.name;
  }
  return first;
}

/** Spending on roads/walls/ramparts: storage above its floor, or (pre-storage) spawn+extensions full. */
function canSpendOnUpkeep(state: RoomState): boolean {
  if (state.storage !== undefined) return reserveOk(state);
  return state.room.energyAvailable >= state.room.energyCapacityAvailable;
}

function lowestRatio<T extends Structure>(list: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestRatio = Infinity;
  for (const s of list) {
    const r = s.hits / s.hitsMax;
    if (r < bestRatio) {
      best = s;
      bestRatio = r;
    }
  }
  return best;
}

/** Per room: tiles holding one of our structures a rampart can protect (cached by structure count). */
const coveredTiles = new Map<string, { structures: number; tiles: Set<number> }>();

function protectedTiles(state: RoomState): Set<number> {
  const name = state.room.name;
  const cached = coveredTiles.get(name);
  if (cached !== undefined && cached.structures === state.structureCount) return cached.tiles;
  const tiles = new Set<number>();
  for (const s of state.room.find(FIND_MY_STRUCTURES)) {
    if (s.structureType === STRUCTURE_RAMPART) continue;
    tiles.add(s.pos.x * 50 + s.pos.y);
  }
  coveredTiles.set(name, { structures: state.structureCount, tiles });
  return tiles;
}

/**
 * How towers treat a fortification:
 *   core    — our rampart on top of one of our structures (spawn, storage, towers…);
 *   exit    — the exit line's walls and gates (FortifyPlanner);
 *   other   — any other rampart of ours: one the player placed (a perimeter), or over a road or
 *             container. It is ours, so builders finish its site; it must not then decay away;
 *   ignored — a constructed wall off the exit line (e.g. a previous owner's): never repaired.
 */
type FortKind = "core" | "exit" | "other" | "ignored";

function fortKind(state: RoomState, f: StructureWall | StructureRampart): FortKind {
  const rampart = f.structureType === STRUCTURE_RAMPART;
  if (rampart && protectedTiles(state).has(f.pos.x * 50 + f.pos.y)) return "core";
  if (isExitFortification(f)) return "exit";
  return rampart ? "other" : "ignored";
}

const decayIn = (f: StructureWall | StructureRampart): number =>
  f.structureType === STRUCTURE_RAMPART ? f.ticksToDecay : Infinity;

/**
 * Weakest fortification below its cap (cap 0 = skip), in rank order:
 *   0. a rampart its next decay would destroy (hits ≤ RAMPART_DECAY_AMOUNT) — soonest decay first,
 *      so a batch of fresh 1-hit ramparts all get saved;
 *   1. the bot's own plan (core ramparts, exit line) — weakest first;
 *   2. other ramparts, once nothing in the plan is below its cap — weakest first.
 */
function weakestBelow(
  state: RoomState,
  cap: (f: StructureWall | StructureRampart, kind: FortKind) => number,
): StructureWall | StructureRampart | undefined {
  let best: StructureWall | StructureRampart | undefined;
  let bestRank = Infinity;
  for (const f of state.fortifications) {
    const kind = fortKind(state, f);
    if (kind === "ignored" || f.hits >= Math.min(cap(f, kind), f.hitsMax)) continue;
    const dying = f.structureType === STRUCTURE_RAMPART && f.hits <= RAMPART_DECAY_AMOUNT;
    const rank = dying ? 0 : kind === "other" ? 2 : 1;
    let better = best === undefined || rank < bestRank;
    if (!better && best !== undefined && rank === bestRank) {
      better = dying ? decayIn(f) < decayIn(best) : f.hits < best.hits;
    }
    if (better) {
      best = f;
      bestRank = rank;
    }
  }
  return best;
}

function imminentRampart(state: RoomState): StructureRampart | undefined {
  return state.ramparts.find((r) => r.ticksToDecay <= 1 && r.hits <= RAMPART_DECAY_AMOUNT);
}

function repairTarget(state: RoomState): Structure | undefined {
  const essential = lowestRatio(state.damaged.filter(isEssentialRepair));
  if (essential !== undefined) return essential;

  // Emergency floor for every rampart of ours (a fresh one has 1 hit and dies at its first decay).
  // Below the reserve, other ramparts only get the repair that saves them from their next decay:
  // upkeep costs the decay rate whatever the floor, so this only defers their one-time fill.
  const cfg = CONFIG.defense;
  const upkeep = canSpendOnUpkeep(state);
  const weakest = weakestBelow(state, (f, kind) => {
    if (f.structureType !== STRUCTURE_RAMPART) return 0;
    return kind === "other" && !upkeep ? RAMPART_DECAY_AMOUNT + 1 : cfg.rampartEmergencyHits;
  });
  if (weakest !== undefined) return weakest;

  if (!upkeep) return undefined;

  const road = lowestRatio(state.damaged.filter((s) => !isEssentialRepair(s)));
  const stored = storageEnergy(state);
  const project = prioritizesInfrastructure(state);
  const surplus = state.storage === undefined || (stored >= CONFIG.storage.surplus && !project);
  const baseline = state.storage !== undefined && stored >= CONFIG.storage.terminalBuildStop;
  const interval = surplus ? cfg.fortifyInterval : cfg.rampartBaselineInterval;
  if ((!baseline && !surplus) || Game.time % interval !== 0) return road;

  const coreGoal = surplus ? (cfg.fortifyTargets[state.rcl] ?? 0) : cfg.rampartCoreBaseline;
  const barrierGoal = surplus && stored >= cfg.fortifyMinStorage ? (cfg.exitFortifyTargets[state.rcl] ?? 0) : 0;
  return weakestBelow(state, (f, kind) => {
    if (kind === "core") return coreGoal;
    if (f.structureType === STRUCTURE_RAMPART && baseline) return Math.max(cfg.rampartBarrierBaseline, barrierGoal);
    return barrierGoal;
  }) ?? road;
}

function repairWithTowers(state: RoomState, towers: readonly StructureTower[]): string | undefined {
  const urgent = imminentRampart(state);
  const reserve = CONFIG.defense.towerRepairReserve;
  const energy = (t: StructureTower): number => t.store.getUsedCapacity(RESOURCE_ENERGY);
  const able = urgent !== undefined ? towers : towers.filter((t) => energy(t) - TOWER_ENERGY_COST >= t.store.getCapacity(RESOURCE_ENERGY) * reserve);
  if (able.length === 0) return undefined;
  const target = urgent ?? repairTarget(state);
  if (target === undefined) return undefined;

  const power = (t: StructureTower): number => towerPower(TOWER_POWER_REPAIR, t.pos.getRangeTo(target));
  const ordered = [...able].sort((a, b) => power(b) - power(a) || energy(b) - energy(a));
  const needed = urgent === undefined ? 1 : RAMPART_DECAY_AMOUNT + 1 - urgent.hits;
  let repaired = 0;
  for (const t of ordered) {
    if (t.repair(target) === OK) repaired += power(t);
    if (repaired >= needed) break;
  }
  return repaired > 0 ? `${target.structureType}@${target.pos.x},${target.pos.y}` : undefined;
}

// ---------------------------------------------------------------------------
// Safe mode
// ---------------------------------------------------------------------------

interface HitReport {
  /** Ids of our objects hit by hostiles last tick. */
  targets: Set<string>;
  /** Hostile ids that attacked our controller last tick. */
  controllerAttackers: Set<string>;
}

function hitsLastTick(room: Room, hostileIds: ReadonlySet<string>): HitReport {
  const report: HitReport = { targets: new Set(), controllerAttackers: new Set() };
  for (const e of eventLog(room.name)) {
    if (!hostileIds.has(e.objectId)) continue;
    if (e.event === EVENT_ATTACK) report.targets.add(e.data.targetId);
    else if (e.event === EVENT_ATTACK_CONTROLLER) report.controllerAttackers.add(e.objectId);
  }
  return report;
}

function checkSafeMode(state: RoomState, list: readonly Assessment[], readyTowers: number): void {
  if (!CONFIG.defense.safeMode) return;
  const ctl = state.room.controller;
  if (ctl === undefined || !ctl.my || ctl.safeMode !== undefined || ctl.safeModeAvailable <= 0) return;
  if (ctl.safeModeCooldown !== undefined) return;

  const dangerous = list.filter((a) => a.dangerous);
  if (dangerous.length === 0) return;

  const core: Structure[] = [...state.spawns, ...state.towers];
  if (state.storage !== undefined) core.push(state.storage);

  const overwhelmed = (a: Assessment): boolean => readyTowers === 0 || a.net <= 0;
  const hits = hitsLastTick(state.room, new Set(dangerous.map((a) => a.creep.id)));
  const range = CONFIG.defense.breachRange;

  let reason: string | undefined;
  // Last resort: a core structure under 50% with a dangerous hostile right next to it.
  const failing = core.find(
    (s) => s.hits < s.hitsMax * 0.5 && dangerous.some((a) => a.creep.pos.inRangeTo(s, range)),
  );
  if (failing !== undefined) {
    reason = `${failing.structureType} at ${Math.round((failing.hits / failing.hitsMax) * 100)}%`;
  } else {
    for (const a of dangerous) {
      if (!overwhelmed(a)) continue;
      if (core.some((s) => hits.targets.has(s.id))) reason = `${a.creep.name} is hitting core structures`;
      else if (hits.controllerAttackers.has(a.creep.id)) reason = `${a.creep.name} is attacking the controller`;
      else if (state.towers.length > 0 && core.some((s) => a.creep.pos.inRangeTo(s, range))) {
        reason = `${a.creep.name} breached the core and towers can't out-damage it`;
      }
      if (reason !== undefined) break;
    }
  }
  if (reason === undefined) return;

  const owners = [...new Set(dangerous.map((a) => a.creep.owner.username))].join(", ");
  const rc = ctl.activateSafeMode();
  const msg = `${state.room.name}: SAFE MODE ${rc === OK ? "ACTIVATED" : `failed (${rc})`} — ${reason}; hostiles: ${owners}`;
  logWarn(`safemode:${state.room.name}`, msg);
  if (rc === OK && CONFIG.defense.notifyOnSafeMode) Game.notify(msg, 0);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export function runDefense(room: Room): void {
  const state = getRoomState(room);
  const ready = state.towers.filter((t) => t.store.getUsedCapacity(RESOURCE_ENERGY) >= TOWER_ENERGY_COST);
  const list = state.hostiles.length > 0 ? assess(state.hostiles, ready) : [];

  let towerEnergy = 0;
  for (const t of state.towers) towerEnergy += t.store.getUsedCapacity(RESOURCE_ENERGY);
  const dangerous = list.filter((a) => a.dangerous);
  if (list.some((a) => isArmed(a.creep))) noteHostileTick(room.name);
  const threat: ThreatLevel =
    list.length === 0
      ? "clear"
      : dangerous.length === 0
        ? "passive"
        : dangerous.some((a) => ready.length === 0 || a.net <= 0)
          ? "overwhelmed"
          : "hostile";

  const status: DefenseStatus = {
    tick: Game.time,
    threat,
    hostiles: list.length,
    healers: list.filter((a) => a.tier === 0).length,
    towers: state.towers.length,
    towerEnergy,
    action: "idle",
  };
  const safe = room.controller?.safeMode;
  if (safe !== undefined) status.safeMode = safe;
  const defenders = roleList(creepsOf(room.name), "defender").filter((c) => c.room.name === room.name).length;
  if (defenders > 0) status.defenders = defenders;
  statuses.set(room.name, status);

  // Safe mode first and in its own guard: a targeting bug must never block it.
  try {
    if (dangerous.length > 0) checkSafeMode(state, list, ready.length);
  } catch (err) {
    logError(`safemode ${room.name}`, err);
  }

  if (ready.length === 0) return;

  const target = pickTarget(list);
  if (target !== undefined) {
    for (const t of ready) t.attack(target.creep);
    status.action = "attack";
    status.target = `${target.creep.owner.username}:${target.creep.name}`;
    status.targetPos = { x: target.creep.pos.x, y: target.creep.pos.y };
    return;
  }

  const healed = healFriendlies(room, ready);
  if (healed !== undefined) {
    status.action = "heal";
    status.target = healed;
    return;
  }

  if (list.length > 0) {
    status.action = "hold"; // hostiles we can't out-damage: keep the energy
    return;
  }

  const repaired = repairWithTowers(state, ready);
  if (repaired !== undefined) {
    status.action = "repair";
    status.target = repaired;
  }
}
