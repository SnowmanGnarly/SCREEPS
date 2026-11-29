// RCL 7–8 endgame structures (Phase 7): factory (compresses surplus base minerals into bars) and
// power spawn (processPower). The exported runEndgame / planEndgameSites / endgameTasks /
// endgameStatus signatures are the contract the Lead's wiring depends on (RoomManager "endgame"
// step, ConstructionManager "endgame" provider, HUD). Heap only: nothing goes into Memory.
//
// Factory: one bar recipe at a time (sticky). A mineral's stock counts terminal + storage + factory
// + what room haulers carry, so loading the factory never changes it — only production does:
//   start:    surplus over CONFIG.endgame.compressAbove ≥ FACTORY_MINERAL_FILL, bar stock < barCap,
//             storage energy ≥ factoryMinStorage (the room's own mineral first, then the others);
//   continue: surplus ≥ one batch and bar stock < barCap (a full run then ends ≤ one batch above
//             compressAbove, and the next one only starts FACTORY_MINERAL_FILL higher: no flapping);
//   pause:    storage energy < factoryMinStorage keeps the recipe (and the factory's load) but
//             stops production and supply, so a low storage never sends components back and forth.
// Bars come out at BAR_COLLECT_AT (any amount once their recipe stopped); every other resource in
// the factory (old components, energy, anything) comes out once the recipe no longer uses it.
//
// Power spawn: processPower() while it holds power + POWER_SPAWN_ENERGY_RATIO energy and storage
// energy ≥ powerMinStorage. Power is stocked from terminal/storage, energy from storage (only while
// storage ≥ powerMinStorage and power is around).
//
// Hauler side (roles/hauler.ts): endgameTasks lists supply/collect work with per-tick claims (task
// key + source stock, like LabManager). Supply loads carry a heap note (target + resource) so the
// hauler delivers exactly there — energy included — and never back into the source; refills start
// below a low mark and run to ~full (no small top-up trips), counting what noted haulers carry.

import { CONFIG } from "../config";
import { logError, logWarn } from "../utils/logger";
import { count } from "../utils/telemetry";
import { creepsOf } from "./creepIndex";
import type { Placement, PlacementCtx } from "./layout";
import { claimPickup, getRoomState, type RoomState, storageEnergy } from "./roomState";
import { storedResource } from "./TerminalManager";

export interface EndgameStatus {
  tick: number;
  factory?: {
    /** Bar being produced (e.g. "utrium_bar"), if any. */
    product?: string;
    cooldown: number;
    /** Why the factory is idle (e.g. "storage low"). */
    idle?: string;
  };
  power?: {
    /** Power in terminal + storage + power spawn. */
    stock: number;
    /** processPower() ran this tick. */
    processing: boolean;
    idle?: string;
  };
}

/** Hauler work for the factory / power spawn. */
export interface EndgameTask {
  /** Unique within the tick; claims are keyed by it. */
  key: string;
  kind: "supply" | "collect";
  /** Supply: the terminal/storage it is withdrawn from; collect: the factory. */
  from: StructureStorage | StructureTerminal | StructureFactory;
  /** Supply: where the load must go (heap note on the hauler); collect: undefined = normal delivery. */
  to: StructureFactory | StructurePowerSpawn | undefined;
  resource: ResourceConstant;
  /** Amount to move, before this tick's claims. */
  amount: number;
}

type EndgameTarget = StructureFactory | StructurePowerSpawn;
type Depot = StructureTerminal | StructureStorage;

interface AnyStore {
  getUsedCapacity(resource?: ResourceConstant): number | null;
  getFreeCapacity(resource?: ResourceConstant): number | null;
}

const used = (store: AnyStore, res: ResourceConstant): number => store.getUsedCapacity(res) ?? 0;

/** The factory is loaded with this much of the recipe's mineral (~3k)... */
const FACTORY_MINERAL_FILL = 3_000;
/** ...and this much energy (~1k). */
const FACTORY_ENERGY_FILL = 1_000;
/** A new compression run needs at least this much surplus over compressAbove (one full load). */
const START_SURPLUS = FACTORY_MINERAL_FILL;
/** Bars of the active recipe leave the factory once it holds this many. */
const BAR_COLLECT_AT = 1_000;
/** A refill runs until the target holds this fraction of its fill level. */
const REFILL_UNTIL = 0.9;
/** Free hub slots considered for the factory / power spawn (nearest to storage wins). */
const SLOT_CHOICES = 6;

// ---------------------------------------------------------------------------
// Bar recipes (from COMMODITIES, built once per global)
// ---------------------------------------------------------------------------

interface BarRecipe {
  mineral: MineralConstant;
  bar: CommodityConstant;
  /** Mineral consumed per produce(). */
  mineralAmount: number;
  /** Energy consumed per produce(). */
  energyAmount: number;
}

/** Base mineral → its compressed bar, in the order "other" minerals are tried. */
const BARS: ReadonlyArray<[MineralConstant, CommodityConstant]> = [
  [RESOURCE_UTRIUM, RESOURCE_UTRIUM_BAR],
  [RESOURCE_HYDROGEN, RESOURCE_REDUCTANT],
  [RESOURCE_OXYGEN, RESOURCE_OXIDANT],
  [RESOURCE_ZYNTHIUM, RESOURCE_ZYNTHIUM_BAR],
  [RESOURCE_KEANIUM, RESOURCE_KEANIUM_BAR],
  [RESOURCE_LEMERGIUM, RESOURCE_LEMERGIUM_BAR],
  [RESOURCE_CATALYST, RESOURCE_PURIFIER],
];

let recipes: BarRecipe[] | undefined;

/**
 * Bar recipes as the engine defines them. Only level-less recipes made of the mineral (+ energy)
 * are used, so any factory (level or not) can produce them; anything else is skipped.
 */
function barRecipes(): BarRecipe[] {
  if (recipes !== undefined) return recipes;
  const table = COMMODITIES as Partial<Record<string, CommodityEntry>>;
  const out: BarRecipe[] = [];
  for (const [mineral, bar] of BARS) {
    const entry = table[bar];
    if (entry === undefined || entry.level !== undefined) continue;
    const components = entry.components as Partial<Record<string, number>>;
    const mineralAmount = components[mineral] ?? 0;
    if (mineralAmount <= 0 || Object.keys(components).some((k) => k !== mineral && k !== RESOURCE_ENERGY)) continue;
    out.push({ mineral, bar, mineralAmount, energyAmount: components[RESOURCE_ENERGY] ?? 0 });
  }
  recipes = out;
  return out;
}

/** Lowest RCL at which the room may have a `type` (CONTROLLER_STRUCTURES). */
function minRcl(type: BuildableStructureConstant): number {
  for (let rcl = 1; rcl <= 8; rcl++) if ((CONTROLLER_STRUCTURES[type][rcl] ?? 0) > 0) return rcl;
  return Infinity;
}

// ---------------------------------------------------------------------------
// Heap state
// ---------------------------------------------------------------------------

interface EndgamePlan {
  tick: number;
  /** Recipe being compressed (sticky), if any. */
  recipe: BarRecipe | undefined;
  /** Recipe kept but production and supply stopped (storage energy low). */
  paused: boolean;
  /** Recipe mineral stock over compressAbove (terminal + storage + factory + carried). */
  surplus: number;
  factoryIdle: string | undefined;
  /** Non-energy resource → amount the room's haulers carry. */
  carried: Map<string, number>;
  /** `${target id}|${resource}` → amount haulers with a supply note carry to that target. */
  inflight: Map<string, number>;
  tasks: EndgameTask[] | undefined;
  /** Per-tick claims: task key → amount taken. */
  taskClaims: Map<string, number>;
  /** `${id}|${resource}` → non-energy amount haulers withdraw this tick (energy: state.pickups). */
  outgoing: Map<string, number>;
  /** dropKey → amount haulers deliver this tick. */
  incoming: Map<string, number>;
}

const plans = new Map<string, EndgamePlan>();
const statuses = new Map<string, EndgameStatus>();
/** Room → bar being compressed (sticky choice; lost on a global reset, then re-adopted). */
const chosen = new Map<string, string>();
/** Refills in progress: `${room}|fm` factory mineral, `|fe` factory energy, `|pp` / `|pe` power spawn. */
const refilling = new Set<string>();

/** Supply note per hauler: the load goes exactly here (heap only; swept for dead creeps). */
export interface SupplyNote {
  target: Id<EndgameTarget>;
  resource: ResourceConstant;
}

const supplyNotes = new Map<string, SupplyNote>();

export function setSupplyNote(creepName: string, target: Id<EndgameTarget>, resource: ResourceConstant): void {
  supplyNotes.set(creepName, { target, resource });
}

export function supplyNote(creepName: string): SupplyNote | undefined {
  return supplyNotes.get(creepName);
}

export function clearSupplyNote(creepName: string): void {
  supplyNotes.delete(creepName);
}

/** Drop notes of creeps that no longer exist. */
export function sweepSupplyNotes(): void {
  for (const name of supplyNotes.keys()) if (!(name in Game.creeps)) supplyNotes.delete(name);
}

/**
 * Sticky refill: starts once `have` drops below `low` (and below half of `high`), then runs until
 * `have` reaches REFILL_UNTIL of `high`. Returns what is still missing to `high` (0 = no refill).
 */
function refillNeed(key: string, have: number, low: number, high: number, floor = 0): number {
  if (high <= 0) {
    refilling.delete(key);
    return 0;
  }
  // `floor`: below one produce() worth the target can't work at all — refill whatever `high` is.
  if (have < Math.min(low, high / 2) || have < floor) refilling.add(key);
  else if (have >= high * REFILL_UNTIL) refilling.delete(key);
  return refilling.has(key) ? Math.max(0, high - have) : 0;
}

function forgetRoom(name: string): void {
  plans.delete(name);
  statuses.delete(name);
  chosen.delete(name);
  for (const k of ["fm", "fe", "pp", "pe"]) refilling.delete(`${name}|${k}`);
}

// ---------------------------------------------------------------------------
// Per-tick plan
// ---------------------------------------------------------------------------

function emptyPlan(): EndgamePlan {
  return {
    tick: Game.time,
    recipe: undefined,
    paused: false,
    surplus: 0,
    factoryIdle: undefined,
    carried: new Map(),
    inflight: new Map(),
    tasks: undefined,
    taskClaims: new Map(),
    outgoing: new Map(),
    incoming: new Map(),
  };
}

const flightKey = (id: string, res: ResourceConstant): string => `${id}|${res}`;
const inflightOf = (plan: EndgamePlan, id: string, res: ResourceConstant): number => plan.inflight.get(flightKey(id, res)) ?? 0;

/** The factory has one shared capacity; the power spawn one per resource. */
function dropKey(target: EndgameTarget, res: ResourceConstant): string {
  return target.structureType === STRUCTURE_FACTORY ? target.id : `${target.id}|${res}`;
}

function scanHaulers(state: RoomState, plan: EndgamePlan): void {
  for (const h of creepsOf(state.room.name)?.byRole.get("hauler") ?? []) {
    if (h.room.name !== state.room.name) continue;
    // Object.keys, not for..in: the Store prototype's methods are enumerable.
    for (const key of Object.keys(h.store)) {
      if (key === RESOURCE_ENERGY) continue;
      const amount = h.store.getUsedCapacity(key as ResourceConstant);
      if (amount > 0) plan.carried.set(key, (plan.carried.get(key) ?? 0) + amount);
    }
    const note = supplyNotes.get(h.name);
    if (note !== undefined) {
      const amount = h.store.getUsedCapacity(note.resource);
      const k = flightKey(note.target, note.resource);
      if (amount > 0) plan.inflight.set(k, (plan.inflight.get(k) ?? 0) + amount);
    }
  }
}

/** Picks (or keeps) the recipe; sets recipe / paused / surplus / factoryIdle on the plan. */
function chooseRecipe(state: RoomState, plan: EndgamePlan, factory: StructureFactory): void {
  const cfg = CONFIG.endgame;
  const name = state.room.name;
  const list = barRecipes();
  const total = (res: ResourceConstant): number =>
    storedResource(state, res) + used(factory.store, res) + (plan.carried.get(res) ?? 0);
  const surplusOf = (r: BarRecipe): number => total(r.mineral) - cfg.compressAbove;
  const capped = (r: BarRecipe): boolean => total(r.bar) >= cfg.barCap;
  // Continue while the surplus covers a batch, or the factory itself still holds one: a market sale
  // mid-run then only stops the refills, never sends the loaded mineral back out.
  const keeps = (r: BarRecipe): boolean =>
    !capped(r) && (surplusOf(r) >= r.mineralAmount || used(factory.store, r.mineral) >= r.mineralAmount);
  const storageOk = storageEnergy(state) >= cfg.factoryMinStorage;

  const prev = chosen.get(name);
  let recipe = prev !== undefined ? list.find((r) => r.bar === prev && keeps(r)) : undefined;
  // After a global reset: keep compressing whatever the factory is already loaded with.
  if (recipe === undefined && prev === undefined) {
    recipe = list.find((r) => used(factory.store, r.mineral) >= r.mineralAmount && keeps(r));
  }
  if (recipe === undefined && storageOk) {
    const own = state.mineral?.mineralType;
    const ordered = own === undefined ? list : [...list.filter((r) => r.mineral === own), ...list.filter((r) => r.mineral !== own)];
    recipe = ordered.find((r) => surplusOf(r) >= Math.max(START_SURPLUS, r.mineralAmount) && !capped(r));
  }

  if (recipe === undefined) {
    chosen.delete(name);
    if (!storageOk) plan.factoryIdle = "storage low";
    else plan.factoryIdle = list.some((r) => surplusOf(r) >= START_SURPLUS) ? "bars capped" : "no surplus";
    return;
  }
  chosen.set(name, recipe.bar);
  plan.recipe = recipe;
  plan.surplus = surplusOf(recipe);
  if (!storageOk) {
    plan.paused = true;
    plan.factoryIdle = `storage low (${recipe.bar})`;
  }
}

function buildPlan(state: RoomState): EndgamePlan {
  const plan = emptyPlan();
  scanHaulers(state, plan);
  const factory = state.factory;
  if (factory === undefined) return plan;
  if (state.rcl < minRcl(STRUCTURE_FACTORY)) {
    chosen.delete(state.room.name);
    plan.factoryIdle = "RCL";
    return plan;
  }
  chooseRecipe(state, plan, factory);
  return plan;
}

/** This tick's plan for the room (built once per tick, by runEndgame or the first hauler asking). */
function endgamePlan(state: RoomState): EndgamePlan {
  const name = state.room.name;
  const cached = plans.get(name);
  if (cached !== undefined && cached.tick === Game.time) return cached;
  let plan: EndgamePlan;
  try {
    plan = buildPlan(state);
  } catch (err) {
    // Haulers ask for the plan every tick: a bug here costs one log line per tick (the empty plan
    // is cached), never the room's energy flow.
    logError(`endgame plan ${name}`, err);
    plan = emptyPlan();
    plan.factoryIdle = "error";
  }
  plans.set(name, plan);
  if (plans.size > 30) {
    for (const [n, p] of plans) if (p.tick !== Game.time) plans.delete(n);
  }
  return plan;
}

// ---------------------------------------------------------------------------
// Hauler tasks
// ---------------------------------------------------------------------------

/** What `from` still holds of `res` after this tick's claims (energy: the shared pickup claims). */
function sourceRemaining(state: RoomState, plan: EndgamePlan, from: EndgameTask["from"], res: ResourceConstant): number {
  const claimed = res === RESOURCE_ENERGY ? (state.pickups.get(from.id) ?? 0) : (plan.outgoing.get(flightKey(from.id, res)) ?? 0);
  return used(from.store as AnyStore, res) - claimed;
}

/** Terminal or storage holding the most `res` after this tick's claims. */
function richestDepot(state: RoomState, plan: EndgamePlan, res: ResourceConstant): { from: Depot; amount: number } | undefined {
  let best: { from: Depot; amount: number } | undefined;
  for (const d of [state.terminal, state.storage]) {
    if (d === undefined) continue;
    const amount = sourceRemaining(state, plan, d, res);
    if (amount > 0 && (best === undefined || amount > best.amount)) best = { from: d, amount };
  }
  return best;
}

function dropRoomOf(plan: EndgamePlan, target: EndgameTarget, res: ResourceConstant): number {
  const store = target.store as AnyStore;
  const free = target.structureType === STRUCTURE_FACTORY ? store.getFreeCapacity() : store.getFreeCapacity(res);
  return (free ?? 0) - (plan.incoming.get(dropKey(target, res)) ?? 0);
}

function buildTasks(state: RoomState, plan: EndgamePlan): EndgameTask[] {
  const cfg = CONFIG.endgame;
  const tasks: EndgameTask[] = [];
  const { factory, powerSpawn, storage, terminal } = state;
  const name = state.room.name;
  if (terminal === undefined && storage === undefined) return tasks;
  const supply = (to: EndgameTarget, from: Depot, resource: ResourceConstant, amount: number): void => {
    if (amount > 0) tasks.push({ key: `supply:${to.id}:${resource}`, kind: "supply", from, to, resource, amount });
  };

  // 1. Factory: recipe mineral (richest depot) and energy (storage) while compressing.
  const recipe = plan.recipe;
  if (factory !== undefined && recipe !== undefined && !plan.paused) {
    const m = recipe.mineral;
    const have = used(factory.store, m) + inflightOf(plan, factory.id, m);
    const need = refillNeed(`${name}|fm`, have, 2 * recipe.mineralAmount, Math.min(FACTORY_MINERAL_FILL, plan.surplus), recipe.mineralAmount);
    const src = need > 0 ? richestDepot(state, plan, m) : undefined;
    if (src !== undefined) supply(factory, src.from, m, Math.min(need, src.amount, dropRoomOf(plan, factory, m)));

    if (storage !== undefined && recipe.energyAmount > 0) {
      const e = RESOURCE_ENERGY;
      const haveE = used(factory.store, e) + inflightOf(plan, factory.id, e);
      const needE = refillNeed(`${name}|fe`, haveE, 2 * recipe.energyAmount, Math.max(FACTORY_ENERGY_FILL, recipe.energyAmount), recipe.energyAmount);
      if (needE > 0) supply(factory, storage, e, Math.min(needE, sourceRemaining(state, plan, storage, e), dropRoomOf(plan, factory, e)));
    }
  } else {
    refilling.delete(`${name}|fm`);
    refilling.delete(`${name}|fe`);
  }

  // 2. Power spawn: power (richest depot), energy (storage, only while processing can happen).
  if (powerSpawn !== undefined && state.rcl >= minRcl(STRUCTURE_POWER_SPAWN)) {
    const p = RESOURCE_POWER;
    const haveP = used(powerSpawn.store, p) + inflightOf(plan, powerSpawn.id, p);
    let depotPower = 0;
    for (const d of [terminal, storage]) if (d !== undefined) depotPower += Math.max(0, sourceRemaining(state, plan, d, p));
    const needP = refillNeed(`${name}|pp`, haveP, POWER_SPAWN_POWER_CAPACITY / 2, Math.min(POWER_SPAWN_POWER_CAPACITY, haveP + depotPower));
    const src = needP > 0 ? richestDepot(state, plan, p) : undefined;
    if (src !== undefined) supply(powerSpawn, src.from, p, Math.min(needP, src.amount, dropRoomOf(plan, powerSpawn, p)));

    const e = RESOURCE_ENERGY;
    if (storage !== undefined && storageEnergy(state) >= cfg.powerMinStorage && haveP + depotPower > 0) {
      const haveE = used(powerSpawn.store, e) + inflightOf(plan, powerSpawn.id, e);
      const needE = refillNeed(`${name}|pe`, haveE, POWER_SPAWN_ENERGY_CAPACITY / 2, POWER_SPAWN_ENERGY_CAPACITY);
      if (needE > 0) supply(powerSpawn, storage, e, Math.min(needE, sourceRemaining(state, plan, storage, e), dropRoomOf(plan, powerSpawn, e)));
    } else {
      refilling.delete(`${name}|pe`);
    }
  } else {
    refilling.delete(`${name}|pp`);
    refilling.delete(`${name}|pe`);
  }

  // 3. Factory output and leftovers. Non-energy loads need terminal/storage room (deliverCargo);
  //    energy goes through the normal energy delivery.
  if (factory !== undefined) {
    let depotFree = 0;
    for (const d of [terminal, storage]) {
      if (d !== undefined) depotFree += Math.max(0, (d.store.getFreeCapacity() ?? 0) - (state.deliveries.get(d.id) ?? 0));
    }
    // Object.keys, not for..in: the Store prototype's methods are enumerable.
    for (const key of Object.keys(factory.store)) {
      const res = key as ResourceConstant;
      const amount = used(factory.store, res);
      if (amount <= 0) continue;
      if (recipe !== undefined && (res === recipe.mineral || res === RESOURCE_ENERGY)) continue; // still in use
      if (recipe !== undefined && res === recipe.bar && amount < BAR_COLLECT_AT) continue;
      const take = res === RESOURCE_ENERGY ? (amount >= CONFIG.economy.withdrawMin ? amount : 0) : Math.min(amount, depotFree);
      if (take > 0) tasks.push({ key: `collect:${factory.id}:${res}`, kind: "collect", from: factory, to: undefined, resource: res, amount: take });
    }
  }
  return tasks;
}

const NO_TASKS: readonly EndgameTask[] = Object.freeze([]);

/** Ordered factory / power-spawn hauler tasks for the room this tick (after lab tasks). */
export function endgameTasks(state: RoomState): readonly EndgameTask[] {
  if (state.factory === undefined && state.powerSpawn === undefined) return NO_TASKS;
  const plan = endgamePlan(state);
  if (plan.tasks === undefined) {
    try {
      plan.tasks = buildTasks(state, plan);
    } catch (err) {
      // Hot path (every empty hauler asks): cache the empty list for the tick.
      logError(`endgame tasks ${state.room.name}`, err);
      plan.tasks = [];
    }
  }
  return plan.tasks;
}

/** What is still up for grabs on `task` after this tick's claims (bounded by the source's stock). */
export function endgameTaskAvailable(state: RoomState, task: EndgameTask): number {
  const plan = endgamePlan(state);
  return Math.min(task.amount - (plan.taskClaims.get(task.key) ?? 0), sourceRemaining(state, plan, task.from, task.resource));
}

export function claimEndgameTask(state: RoomState, task: EndgameTask, amount: number): void {
  const plan = endgamePlan(state);
  plan.taskClaims.set(task.key, (plan.taskClaims.get(task.key) ?? 0) + amount);
  if (task.resource === RESOURCE_ENERGY) {
    claimPickup(state, task.from.id, amount); // shared with availableEnergy (storage takers)
  } else {
    const k = flightKey(task.from.id, task.resource);
    plan.outgoing.set(k, (plan.outgoing.get(k) ?? 0) + amount);
  }
}

/** How much of `res` a hauler can still put into `target` this tick (after delivery claims). */
export function endgameDropRoom(state: RoomState, target: EndgameTarget, res: ResourceConstant): number {
  return dropRoomOf(endgamePlan(state), target, res);
}

export function claimEndgameDrop(state: RoomState, target: EndgameTarget, res: ResourceConstant, amount: number): void {
  const plan = endgamePlan(state);
  const k = dropKey(target, res);
  plan.incoming.set(k, (plan.incoming.get(k) ?? 0) + amount);
}

// ---------------------------------------------------------------------------
// Structures
// ---------------------------------------------------------------------------

type FactoryStatus = NonNullable<EndgameStatus["factory"]>;
type PowerStatus = NonNullable<EndgameStatus["power"]>;

function runFactory(state: RoomState, factory: StructureFactory): FactoryStatus {
  const plan = endgamePlan(state);
  const status: FactoryStatus = { cooldown: factory.cooldown };
  const recipe = plan.recipe;
  if (recipe === undefined || plan.paused) {
    status.idle = plan.factoryIdle ?? "idle";
    return status;
  }
  status.product = recipe.bar;
  if (factory.cooldown > 0) return status;
  if (used(factory.store, recipe.mineral) < recipe.mineralAmount || used(factory.store, RESOURCE_ENERGY) < recipe.energyAmount) {
    return status; // loading
  }
  const rc = factory.produce(recipe.bar);
  if (rc === OK) count(state.room.name, "fb", (COMMODITIES as Partial<Record<string, CommodityEntry>>)[recipe.bar]?.amount ?? 0);
  if (rc !== OK) logWarn(`factory ${state.room.name} ${rc}`, `${state.room.name}: factory.produce(${recipe.bar}) returned ${rc}`);
  return status;
}

function runPowerSpawn(state: RoomState, ps: StructurePowerSpawn): PowerStatus {
  const power = used(ps.store, RESOURCE_POWER);
  const status: PowerStatus = { stock: storedResource(state, RESOURCE_POWER) + power, processing: false };
  if (state.rcl < minRcl(STRUCTURE_POWER_SPAWN)) status.idle = "RCL";
  else if (power < 1) status.idle = "no power";
  else if (storageEnergy(state) < CONFIG.endgame.powerMinStorage) status.idle = "storage low";
  else if (used(ps.store, RESOURCE_ENERGY) < POWER_SPAWN_ENERGY_RATIO) status.idle = "no energy";
  else {
    const rc = ps.processPower();
    status.processing = rc === OK;
    if (rc === OK) count(state.room.name, "pp");
    if (rc !== OK) status.idle = `error ${rc}`;
  }
  return status;
}

/** Per-room step (profiled as "endgame" by RoomManager). */
export function runEndgame(room: Room): void {
  const state = getRoomState(room);
  const { factory, powerSpawn } = state;
  if (factory === undefined && powerSpawn === undefined) {
    forgetRoom(room.name);
    return;
  }
  const status: EndgameStatus = { tick: Game.time };
  if (factory !== undefined) {
    try {
      status.factory = runFactory(state, factory);
    } catch (err) {
      logError(`factory ${room.name}`, err);
      status.factory = { cooldown: factory.cooldown, idle: "error" };
    }
  }
  if (powerSpawn !== undefined) {
    try {
      status.power = runPowerSpawn(state, powerSpawn);
    } catch (err) {
      logError(`power spawn ${room.name}`, err);
      status.power = { stock: 0, processing: false, idle: "error" };
    }
  }
  statuses.set(room.name, status);
}

/** Latest status for the HUD (undefined when the room has neither structure). */
export function endgameStatus(roomName: string): EndgameStatus | undefined {
  const s = statuses.get(roomName);
  if (s === undefined || Game.time - s.tick > 1) return undefined;
  return s;
}

// ---------------------------------------------------------------------------
// Construction provider
// ---------------------------------------------------------------------------

/**
 * ConstructionManager provider: factory (RCL 7+) and power spawn (RCL 8) sites, as many as
 * CONTROLLER_STRUCTURES allows (ctx.missing). Luxury sites: only with a terminal and storage energy
 * ≥ siteMinStorage. Each goes on the free hub slot nearest to storage (of the first few). Claims
 * every returned tile.
 */
export function planEndgameSites(ctx: PlacementCtx): Placement[] {
  const { state } = ctx;
  if (state.terminal === undefined || storageEnergy(state) < CONFIG.endgame.siteMinStorage) return [];
  const want: BuildableStructureConstant[] = [];
  if (ctx.missing(STRUCTURE_FACTORY) > 0) want.push(STRUCTURE_FACTORY);
  if (ctx.missing(STRUCTURE_POWER_SPAWN) > 0) want.push(STRUCTURE_POWER_SPAWN);
  if (want.length === 0) return [];

  const anchor = (state.storage ?? state.terminal).pos;
  const slots = ctx
    .freeHubSlots(want.length + SLOT_CHOICES)
    .map((xy, i) => ({ xy, i, r: anchor.getRangeTo(xy.x, xy.y) }))
    .sort((a, b) => a.r - b.r || a.i - b.i);
  const out: Placement[] = [];
  for (const type of want) {
    const slot = slots.shift();
    if (slot === undefined) break;
    ctx.claim(slot.xy);
    out.push({ xy: slot.xy, type });
  }
  return out;
}
