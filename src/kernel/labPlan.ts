// Tick-local reaction and boost plan, reconstructed from labs, depots and hauler cargo.

import { CONFIG } from "../config";
import { isArmed } from "../utils/combat";
import { logError } from "../utils/logger";
import { creepsOf } from "./creepIndex";
import { defendersWanted } from "./DefenseManager";
import { supplyNote } from "./EndgameManager";
import { type LabLayout, layoutOf } from "./labLayout";
import type { RoomState } from "./roomState";

/** Body part groups supported by defensive boosts. */
export type CombatBoostKind = "attack" | "ranged" | "tough";

type LabMineral = MineralConstant | MineralCompoundConstant;
export type Depot = StructureTerminal | StructureStorage;

/** Structure a hauler withdraws a lab/mineral load from. */
export type LabTaskSource = StructureLab | Depot;

export interface LabTask {
  /** Unique within the tick; claims are keyed by it. */
  key: string;
  kind: "wrong" | "combat" | "fill" | "output" | "leftover" | "boost" | "share" | "market";
  from: LabTaskSource;
  resource: ResourceConstant;
  /** Amount to move, before this tick's claims. */
  amount: number;
  /**
   * Defense-alert work (empty / stock the combat lab): the designated lab hauler still takes these
   * while hostiles are in the room, when it otherwise stays on energy.
   */
  alert?: boolean;
}

export interface AnyStore {
  getUsedCapacity(resource?: ResourceConstant): number | null;
  getFreeCapacity(resource?: ResourceConstant): number | null;
}

export function labMineral(lab: StructureLab): { type: LabMineral; amount: number } | undefined {
  const type = lab.mineralType;
  if (type === null || type === undefined) return undefined;
  const amount = lab.store.getUsedCapacity(type);
  return amount > 0 ? { type, amount } : undefined;
}

export function labAmount(lab: StructureLab, res: ResourceConstant): number {
  return lab.mineralType === res ? ((lab.store as AnyStore).getUsedCapacity(res) ?? 0) : 0;
}

export function used(store: AnyStore, res: ResourceConstant): number {
  return store.getUsedCapacity(res) ?? 0;
}

/** Amount of `res` in the room's terminal + storage. */
function stored(state: RoomState, res: ResourceConstant): number {
  return (state.terminal !== undefined ? used(state.terminal.store, res) : 0) + (state.storage !== undefined ? used(state.storage.store, res) : 0);
}

// ---------------------------------------------------------------------------
// Reactions table (reverse lookup, built once per global)
// ---------------------------------------------------------------------------

let reagentTable: Map<string, [ResourceConstant, ResourceConstant]> | undefined;

/** The two reagents that react into `product` (undefined for base minerals / unknown names). */
export function reagentsOf(product: string): [ResourceConstant, ResourceConstant] | undefined {
  if (reagentTable === undefined) {
    const table = new Map<string, [ResourceConstant, ResourceConstant]>();
    for (const a of Object.keys(REACTIONS)) {
      const row = REACTIONS[a];
      if (row === undefined) continue;
      for (const b of Object.keys(row)) {
        const p = row[b];
        if (p !== undefined && !table.has(p)) table.set(p, [a as ResourceConstant, b as ResourceConstant]);
      }
    }
    reagentTable = table;
  }
  return reagentTable.get(product);
}


export interface LabPlan {
  tick: number;
  inputs: [StructureLab, StructureLab] | undefined;
  /** Reagent for each input lab (same order) while a product is chosen. */
  reagents: [ResourceConstant, ResourceConstant] | undefined;
  product: ResourceConstant | undefined;
  /** Product in terminal + storage + reaction labs + hauler stores. */
  productStock: number;
  /** Production (and input refills) stop once productStock reaches this. */
  productGoal: number;
  /** Reaction labs in use (the boost and combat labs excluded while they serve). */
  reactions: StructureLab[];
  /** Set only while an upgrade boost compound is stocked. */
  boostLab: StructureLab | undefined;
  boostCompound: ResourceConstant | undefined;
  /** Set only during a defense alert while a combat compound is chosen. */
  combatLab: StructureLab | undefined;
  combatCompound: ResourceConstant | undefined;
  combatKind: CombatBoostKind | undefined;
  /** Non-energy resources the room's haulers carry (start of tick). */
  carried: Map<string, number>;
  idle: string | undefined;
  tasks: LabTask[] | undefined;
  /** Per-tick claims: task key → amount taken. */
  taskClaims: Map<string, number>;
  /** `${id}|${resource}` → amount haulers will withdraw this tick. */
  outgoing: Map<string, number>;
  /** Structure id → mineral amount haulers will deliver this tick. */
  incoming: Map<string, number>;
  /** Boost-lab mineral/energy reserved by upgraders this tick. */
  boostClaims: { mineral: number; energy: number };
  /** Combat-lab mineral/energy reserved by defenders this tick. */
  combatClaims: { mineral: number; energy: number };
  /** Boost-type lab whose energy refill is due (computed once per tick, see boostEnergy). */
  energy: { lab: StructureLab | undefined; need: number } | undefined;
}

const plans = new Map<string, LabPlan>();
/** Room → product being made and its goal (kept until goal / reagents out). Heap only. */
const currentProduct = new Map<string, { product: ResourceConstant; goal: number }>();
/** Room → boost compound the boost lab is stocked with. Heap only. */
const currentBoost = new Map<string, ResourceConstant>();
/** Room → combat lab and its compound while a defense alert lasts. Heap only. */
const currentCombat = new Map<string, { lab: Id<StructureLab>; compound: ResourceConstant }>();
/** Room → last tick a defense-alert trigger (defender or armed hostile) was seen. Heap only. */
const alertSeen = new Map<string, number>();
/** A defense alert outlasts its last trigger by this many ticks (no restock/empty flapping). */
const ALERT_LINGER = 50;
/**
 * Room → most WORK parts seen on one of its upgraders. Sticky (heap only), so the boost threshold
 * doesn't drop — and the boost lab flip off and on — while only a small upgrader happens to be alive.
 */
const upgraderParts = new Map<string, number>();
/** Room → ids of its boost-type labs being refilled with energy (started below half, run to 90 %). */
export const refilling = new Map<string, Set<string>>();
/** Recipe trees are walked at most this deep (tier 3 compounds need 4 levels). */
const MAX_CHAIN_DEPTH = 6;

const COMBAT_KINDS: readonly CombatBoostKind[] = ["attack", "ranged", "tough"];

export const carriedOf = (plan: LabPlan, res: ResourceConstant): number => plan.carried.get(res) ?? 0;

function carriedByHaulers(state: RoomState): Map<string, number> {
  const out = new Map<string, number>();
  for (const h of creepsOf(state.room.name)?.byRole.get("hauler") ?? []) {
    if (h.room.name !== state.room.name) continue;
    // A load bound for the factory / power spawn (EndgameManager supply note) isn't lab stock.
    if (supplyNote(h.name) !== undefined) continue;
    // Object.keys, not for..in: the Store prototype's methods are enumerable.
    for (const key of Object.keys(h.store)) {
      if (key === RESOURCE_ENERGY) continue;
      const amount = h.store.getUsedCapacity(key as ResourceConstant);
      if (amount > 0) out.set(key, (out.get(key) ?? 0) + amount);
    }
  }
  return out;
}

function emptyPlan(carried: Map<string, number>): LabPlan {
  return {
    tick: Game.time,
    inputs: undefined,
    reagents: undefined,
    product: undefined,
    productStock: 0,
    productGoal: CONFIG.labs.productTarget,
    reactions: [],
    boostLab: undefined,
    boostCompound: undefined,
    combatLab: undefined,
    combatCompound: undefined,
    combatKind: undefined,
    carried,
    idle: undefined,
    tasks: undefined,
    taskClaims: new Map(),
    outgoing: new Map(),
    incoming: new Map(),
    boostClaims: { mineral: 0, energy: 0 },
    combatClaims: { mineral: 0, energy: 0 },
    energy: undefined,
  };
}

/** Drop every heap note for a room without (active) labs. */
function forgetRoom(name: string): void {
  currentProduct.delete(name);
  currentBoost.delete(name);
  currentCombat.delete(name);
  alertSeen.delete(name);
  upgraderParts.delete(name);
  refilling.delete(name);
}

/**
 * Boost compound for the boost lab: one of CONFIG.labs.upgradeBoosts (best first) with enough in
 * terminal + storage + boost lab + hauler stores to boost the room's biggest upgrader's WORK parts.
 * Sticky: the current compound stays while it still qualifies.
 */
function chooseBoost(state: RoomState, plan: LabPlan, lab: StructureLab): ResourceConstant | undefined {
  const cfg = CONFIG.labs;
  const name = state.room.name;
  if (!cfg.boostUpgraders || cfg.upgradeBoosts.length === 0) return undefined;

  let parts = upgraderParts.get(name) ?? 1;
  for (const u of creepsOf(name)?.byRole.get("upgrader") ?? []) {
    let work = 0;
    for (const p of u.body) if (p.type === WORK) work++;
    if (work > parts) parts = work;
  }
  upgraderParts.set(name, parts);
  // reserveUpgradeBoost boosts an upgrader once the lab covers at least half of its WORK parts.
  const threshold = LAB_BOOST_MINERAL * Math.ceil(parts / 2);
  const total = (c: ResourceConstant): number => stored(state, c) + labAmount(lab, c) + carriedOf(plan, c);

  const prev = currentBoost.get(name);
  if (prev !== undefined && cfg.upgradeBoosts.includes(prev) && total(prev) >= threshold) return prev;
  // After a global reset, keep whatever the lab is already stocked with if it still qualifies.
  const inLab = lab.mineralType;
  const order = inLab !== null && cfg.upgradeBoosts.includes(inLab) ? [inLab, ...cfg.upgradeBoosts] : cfg.upgradeBoosts;
  for (const c of order) {
    const res = c as ResourceConstant;
    if (total(res) >= threshold) {
      currentBoost.set(name, res);
      return res;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Combat boosts (defense alert)
// ---------------------------------------------------------------------------

function combatKindOf(compound: string): CombatBoostKind | undefined {
  for (const k of COMBAT_KINDS) if (CONFIG.labs.combatBoosts[k].includes(compound)) return k;
  return undefined;
}

/**
 * Defense alert: armed hostiles in the room AND defender demand — a defender homed here (spawning
 * included) or towers that can't clear them in time (DefenseManager.defendersWanted). An invader the
 * towers kill in a few ticks never lends a lab, and a defender parked after the fight doesn't keep
 * the alert alive. Lasts ALERT_LINGER ticks past the last trigger, so a hostile stepping in and out
 * of the room doesn't make haulers stock and empty the combat lab over and over.
 */
function combatAlert(state: RoomState): boolean {
  const name = state.room.name;
  if (state.hostiles.some(isArmed) && ((creepsOf(name)?.byRole.get("defender")?.length ?? 0) > 0 || defendersWanted(state))) {
    alertSeen.set(name, Game.time);
  }
  const seen = alertSeen.get(name);
  if (seen === undefined) return false;
  if (Game.time - seen > ALERT_LINGER) {
    alertSeen.delete(name);
    return false;
  }
  return true;
}

interface DefenderNeeds {
  defenders: number;
  /** Unboosted parts of each kind over all the room's defenders. */
  total: Record<CombatBoostKind, number>;
  /** Most unboosted parts of each kind on one defender. */
  max: Record<CombatBoostKind, number>;
}

function defenderNeeds(name: string): DefenderNeeds {
  const out: DefenderNeeds = { defenders: 0, total: { attack: 0, ranged: 0, tough: 0 }, max: { attack: 0, ranged: 0, tough: 0 } };
  for (const d of creepsOf(name)?.byRole.get("defender") ?? []) {
    out.defenders++;
    const n: Record<CombatBoostKind, number> = { attack: 0, ranged: 0, tough: 0 };
    for (const p of d.body) {
      if (p.boost !== undefined) continue;
      if (p.type === ATTACK) n.attack++;
      else if (p.type === RANGED_ATTACK) n.ranged++;
      else if (p.type === TOUGH) n.tough++;
    }
    for (const k of COMBAT_KINDS) {
      out.total[k] += n[k];
      out.max[k] = Math.max(out.max[k], n[k]);
    }
  }
  return out;
}

/**
 * Combat lab compound: for the kind the room's defenders carry the most unboosted parts of (ties
 * and no defenders yet: attack, ranged, tough), the first CONFIG.labs.combatBoosts compound with
 * enough in terminal + storage + this lab + hauler stores to boost half of the biggest defender's
 * parts of that kind (reserveCombatBoost's minimum). Sticky: the current compound stays while it
 * still qualifies, unless its kind is fully boosted and another kind can be served.
 */
function chooseCombat(state: RoomState, plan: LabPlan, lab: StructureLab): { compound: ResourceConstant; kind: CombatBoostKind } | undefined {
  const name = state.room.name;
  const needs = defenderNeeds(name);
  const threshold = (k: CombatBoostKind): number => LAB_BOOST_MINERAL * Math.ceil(Math.max(1, needs.max[k]) / 2);
  const total = (c: ResourceConstant): number => stored(state, c) + labAmount(lab, c) + carriedOf(plan, c);
  const qualifying = (k: CombatBoostKind): ResourceConstant | undefined => {
    const list = CONFIG.labs.combatBoosts[k];
    // What the lab already holds first (also carries a stocked lab over a global reset).
    const inLab = lab.mineralType;
    const order = inLab !== null && list.includes(inLab) ? [inLab, ...list] : list;
    for (const c of order) if (total(c as ResourceConstant) >= threshold(k)) return c as ResourceConstant;
    return undefined;
  };

  const prev = currentCombat.get(name)?.compound;
  const prevKind = prev !== undefined ? combatKindOf(prev) : undefined;
  if (prev !== undefined && prevKind !== undefined && total(prev) >= threshold(prevKind)) {
    const servable = COMBAT_KINDS.some((k) => k !== prevKind && needs.total[k] > 0 && qualifying(k) !== undefined);
    if (needs.total[prevKind] > 0 || !servable) return { compound: prev, kind: prevKind };
  }
  const kinds = COMBAT_KINDS.map((k, i) => ({ k, i })).sort((a, b) => needs.total[b.k] - needs.total[a.k] || a.i - b.i);
  for (const { k } of kinds) {
    if (needs.defenders > 0 && needs.total[k] === 0) continue;
    const c = qualifying(k);
    if (c !== undefined) return { compound: c, kind: k };
  }
  return undefined;
}

/**
 * The lab lent to combat boosting: a non-input lab other than the active boost lab — non-reaction
 * labs first, the boost-lab candidate after the other non-reaction labs, then closest to the spawn.
 * Sticky for the alert while it stays usable.
 */
function pickCombatLab(state: RoomState, layout: LabLayout, plan: LabPlan): StructureLab | undefined {
  const inputs = plan.inputs;
  const usable = (l: StructureLab): boolean => l !== plan.boostLab && (inputs === undefined || (l !== inputs[0] && l !== inputs[1]));
  const prev = currentCombat.get(state.room.name)?.lab;
  if (prev !== undefined) {
    const lab = state.labs.find((l) => l.id === prev);
    if (lab !== undefined && usable(lab)) return lab;
  }
  const anchor = state.spawns[0]?.pos ?? state.storage?.pos;
  let best: StructureLab | undefined;
  let bestScore = Infinity;
  for (const l of state.labs) {
    if (!usable(l)) continue;
    const score =
      (layout.reactions.includes(l.id) ? 1000 : 0) + (l.id === layout.boost ? 500 : 0) + (anchor !== undefined ? l.pos.getRangeTo(anchor) : 0);
    if (score < bestScore || (score === bestScore && best !== undefined && l.id < best.id)) {
      best = l;
      bestScore = score;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Product choice (inRoom list / empire chain planner)
// ---------------------------------------------------------------------------

function setProduct(
  plan: LabPlan,
  inputs: [StructureLab, StructureLab],
  product: ResourceConstant,
  r: [ResourceConstant, ResourceConstant],
  stock: number,
  goal: number,
): void {
  plan.product = product;
  plan.productStock = stock;
  plan.productGoal = goal;
  // Keep whatever is already loaded where it is (fewer labs to empty).
  const holds = (lab: StructureLab, res: ResourceConstant): number => (lab.mineralType === res ? 1 : 0);
  const straight = holds(inputs[0], r[0]) + holds(inputs[1], r[1]);
  const swapped = holds(inputs[0], r[1]) + holds(inputs[1], r[0]);
  plan.reagents = swapped > straight ? [r[1], r[0]] : [r[0], r[1]];
}

let chainGoalTable: Map<string, number> | undefined;

/**
 * Goal of a product in the empire chain: its own CONFIG.labs.targets entry, else that of the first
 * target (in order) whose recipe tree contains it. Built once per global.
 */
function chainGoal(product: string): number | undefined {
  if (chainGoalTable === undefined) {
    const targets = CONFIG.labs.targets;
    const table = new Map<string, number>();
    const visit = (node: string, goal: number, depth: number): void => {
      const r = reagentsOf(node);
      if (r === undefined || depth > MAX_CHAIN_DEPTH) return;
      if (!table.has(node)) table.set(node, goal);
      for (const c of r) visit(c, targets[c] ?? goal, depth + 1);
    };
    for (const t of Object.keys(targets)) {
      const goal = targets[t];
      if (goal !== undefined && goal > 0) visit(t, goal, 0);
    }
    chainGoalTable = table;
  }
  return chainGoalTable.get(product);
}

interface ChainPick {
  product: ResourceConstant;
  goal: number;
  reagents: [ResourceConstant, ResourceConstant];
  depth: number;
}

type StockFn = (res: ResourceConstant) => number;

/**
 * What to make for `node`: the node itself when both its reagents are stocked (≥ minReagent);
 * else, below each missing reagent, the deepest node whose two reagents are both stocked (ties:
 * first reagent). Base minerals can't be made here (sharing brings them); an intermediate already
 * at its goal (e.g. still in the reaction labs) is waited for, not made again.
 */
function walkChain(node: string, goal: number, depth: number, reagentStock: StockFn, productStock: StockFn): ChainPick | undefined {
  const r = reagentsOf(node);
  if (r === undefined || depth > MAX_CHAIN_DEPTH) return undefined;
  const min = CONFIG.labs.minReagent;
  const have = [reagentStock(r[0]) >= min, reagentStock(r[1]) >= min];
  if (have[0] === true && have[1] === true) return { product: node as ResourceConstant, goal, reagents: r, depth };
  let best: ChainPick | undefined;
  for (let i = 0; i < 2; i++) {
    const res = r[i];
    if (res === undefined || have[i] === true) continue;
    const childGoal = CONFIG.labs.targets[res] ?? goal;
    if (productStock(res) >= childGoal) continue;
    const pick = walkChain(res, childGoal, depth + 1, reagentStock, productStock);
    if (pick !== undefined && (best === undefined || pick.depth > best.depth)) best = pick;
  }
  return best;
}

/** What the two input labs are loaded with would react into (undefined = not both loaded). */
function loadedProduct(inputs: [StructureLab, StructureLab]): string | undefined {
  const m0 = labMineral(inputs[0])?.type;
  const m1 = labMineral(inputs[1])?.type;
  const table = REACTIONS as Readonly<Record<string, Readonly<Record<string, string>> | undefined>>;
  return m0 !== undefined && m1 !== undefined ? table[m0]?.[m1] : undefined;
}

function chooseProduct(state: RoomState, plan: LabPlan, inputs: [StructureLab, StructureLab]): void {
  const cfg = CONFIG.labs;
  const name = state.room.name;
  const empire = cfg.reagentSource === "empire";
  const reagentStock: StockFn = (res) => stored(state, res) + labAmount(inputs[0], res) + labAmount(inputs[1], res) + carriedOf(plan, res);
  const productStock: StockFn = (res) => {
    let n = stored(state, res) + carriedOf(plan, res);
    for (const l of plan.reactions) n += labAmount(l, res);
    // Product parked in the combat / boost lab (e.g. UH lent to defenders) still counts toward its goal.
    if (plan.combatLab !== undefined) n += labAmount(plan.combatLab, res);
    if (plan.boostLab !== undefined) n += labAmount(plan.boostLab, res);
    return n;
  };

  // Keep the current product until it reaches its goal or a reagent runs out (stocks include
  // loads haulers are carrying, so a delivery in progress never ends it).
  let keep = currentProduct.get(name);
  if (keep === undefined) {
    // After a global reset: carry on with whatever the input labs are already loaded with.
    const loaded = loadedProduct(inputs);
    const goal = loaded === undefined ? undefined : (empire ? chainGoal(loaded) : undefined) ?? (cfg.products.includes(loaded) ? cfg.productTarget : undefined);
    if (loaded !== undefined && goal !== undefined) keep = { product: loaded as ResourceConstant, goal };
  }
  const keepReagents = keep !== undefined ? reagentsOf(keep.product) : undefined;
  if (keep !== undefined && keepReagents !== undefined) {
    const stock = productStock(keep.product);
    if (reagentStock(keepReagents[0]) >= LAB_REACTION_AMOUNT && reagentStock(keepReagents[1]) >= LAB_REACTION_AMOUNT && stock < keep.goal) {
      currentProduct.set(name, keep);
      setProduct(plan, inputs, keep.product, keepReagents, stock, keep.goal);
      return;
    }
  }

  let atTarget = false;
  if (empire) {
    // Chain planner: first target below its goal with something makeable in its recipe tree.
    for (const t of Object.keys(cfg.targets)) {
      const goal = cfg.targets[t];
      if (goal === undefined || goal <= 0) continue;
      if (productStock(t as ResourceConstant) >= goal) {
        atTarget = true;
        continue;
      }
      const pick = walkChain(t, goal, 0, reagentStock, productStock);
      if (pick === undefined) continue;
      currentProduct.set(name, { product: pick.product, goal: pick.goal });
      setProduct(plan, inputs, pick.product, pick.reagents, productStock(pick.product), pick.goal);
      return;
    }
  } else {
    for (const p of cfg.products) {
      const r = reagentsOf(p);
      if (r === undefined) continue;
      if (reagentStock(r[0]) < cfg.minReagent || reagentStock(r[1]) < cfg.minReagent) continue;
      const res = p as ResourceConstant;
      const stock = productStock(res);
      if (stock >= cfg.productTarget) {
        atTarget = true;
        continue;
      }
      currentProduct.set(name, { product: res, goal: cfg.productTarget });
      setProduct(plan, inputs, res, r, stock, cfg.productTarget);
      return;
    }
  }
  if (empire) {
    // Some usable local pairs (such as K + H) are outside the boost targets.
    for (const p of cfg.products) {
      const r = reagentsOf(p);
      if (r === undefined || reagentStock(r[0]) < cfg.minReagent || reagentStock(r[1]) < cfg.minReagent) continue;
      const stock = productStock(p as ResourceConstant);
      if (stock >= cfg.productTarget) continue;
      const product = p as ResourceConstant;
      currentProduct.set(name, { product, goal: cfg.productTarget });
      setProduct(plan, inputs, product, r, stock, cfg.productTarget);
      return;
    }
  }
  plan.idle = atTarget ? "no recipe available below target" : "no stocked reagent pair";
}

function buildPlan(state: RoomState): LabPlan {
  const plan = emptyPlan(carriedByHaulers(state));
  const name = state.room.name;
  if (state.rcl < CONFIG.labs.fromRcl || state.labs.length === 0) {
    forgetRoom(name);
    return plan;
  }

  const layout = layoutOf(state);
  const byId = new Map<string, StructureLab>();
  for (const l of state.labs) byId.set(l.id, l);
  const in0 = layout.inputs !== undefined ? byId.get(layout.inputs[0]) : undefined;
  const in1 = layout.inputs !== undefined ? byId.get(layout.inputs[1]) : undefined;
  const inputs: [StructureLab, StructureLab] | undefined = in0 !== undefined && in1 !== undefined ? [in0, in1] : undefined;
  const reactionLabs: StructureLab[] = [];
  for (const id of layout.reactions) {
    const l = byId.get(id);
    if (l !== undefined) reactionLabs.push(l);
  }
  plan.inputs = inputs;

  // Defense alert first: a combat lab sitting on the (idle) boost-lab candidate keeps upgrade
  // boosting off until the alert ends, instead of both roles fighting over one lab.
  const alert = combatAlert(state);
  if (!alert) currentCombat.delete(name);
  const combatPrev = currentCombat.get(name);

  const candidate = layout.boost !== undefined ? byId.get(layout.boost) : undefined;
  const hasSpareLab = candidate !== undefined && (reactionLabs.length > 1 || !reactionLabs.includes(candidate));
  const compound = hasSpareLab && combatPrev?.lab !== candidate.id ? chooseBoost(state, plan, candidate) : undefined;
  if (candidate !== undefined && compound !== undefined) {
    plan.boostLab = candidate;
    plan.boostCompound = compound;
  } else {
    currentBoost.delete(name);
  }

  if (alert) {
    const lab = pickCombatLab(state, layout, plan);
    const choice = lab !== undefined ? chooseCombat(state, plan, lab) : undefined;
    if (lab !== undefined && choice !== undefined) {
      plan.combatLab = lab;
      plan.combatCompound = choice.compound;
      plan.combatKind = choice.kind;
      currentCombat.set(name, { lab: lab.id, compound: choice.compound });
    } else {
      currentCombat.delete(name);
    }
  }
  plan.reactions = reactionLabs.filter((l) => l !== plan.boostLab && l !== plan.combatLab);

  const lent: string[] = [];
  if (plan.boostCompound !== undefined) lent.push(`boost ${plan.boostCompound}`);
  if (plan.combatCompound !== undefined) lent.push(`combat ${plan.combatCompound}`);
  const note = lent.length > 0 ? ` · ${lent.join(" · ")}` : "";
  if (inputs === undefined) plan.idle = (state.labs.length < 2 ? "need 2 labs" : "no input pair") + note;
  else if (reactionLabs.length === 0) plan.idle = `waiting for a reaction lab${note}`;
  else {
    // Also while every reaction lab is lent to boosting: the product (and loaded inputs) stay
    // put and reactions resume once boosting ends, instead of emptying and refilling the inputs.
    chooseProduct(state, plan, inputs);
    if (plan.reactions.length === 0) plan.idle = `reaction lab lent${note}`;
    else if (plan.idle !== undefined) plan.idle += note;
  }

  if (plan.product === undefined) currentProduct.delete(name);
  return plan;
}

/** This tick's lab plan for the room (built once per tick, by runLabs or the first creep asking). */
export function labPlan(state: RoomState): LabPlan {
  const name = state.room.name;
  const cached = plans.get(name);
  if (cached !== undefined && cached.tick === Game.time) return cached;
  let plan: LabPlan;
  try {
    plan = buildPlan(state);
  } catch (err) {
    // Every hauler and upgrader asks for the plan each tick: a bug here must cost one log line per
    // tick (the empty plan is cached), never the room's energy flow.
    logError(`lab plan ${name}`, err);
    plan = emptyPlan(new Map());
    plan.idle = "error";
  }
  plans.set(name, plan);
  if (plans.size > 30) {
    for (const [n, p] of plans) if (p.tick !== Game.time) plans.delete(n);
  }
  return plan;
}
