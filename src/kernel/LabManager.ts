// Run lab reactions and expose the mineral hauling, boost reservations and status APIs.

import { CONFIG } from "../config";
import { logError } from "../utils/logger";
import { count } from "../utils/telemetry";
import {
  type AnyStore, type CombatBoostKind, type Depot, type LabPlan, type LabTask, type LabTaskSource,
  carriedOf, labAmount, labMineral, labPlan, refilling, used,
} from "./labPlan";
import { marketStagingNeed } from "./MarketManager";
import { constructionProject, getRoomState, type RoomState, storageEnergy } from "./roomState";
import { mineralShareStaging } from "./TerminalManager";

export { planLabSites } from "./labLayout";
export { type CombatBoostKind, type LabTask, type LabTaskSource, reagentsOf } from "./labPlan";

const statuses = new Map<string, LabStatus>();
const BOOST_REFILL_UNTIL = LAB_ENERGY_CAPACITY * 0.9;
const MIN_SHARE_LOAD = LAB_REACTION_AMOUNT;

export interface LabStatus {
  tick: number;
  /** Product being made, if any. */
  product?: string;
  /** Our labs in the room. */
  labs: number;
  /** Reaction labs that ran a reaction this tick. */
  reacting: number;
  /** Reagents currently in the two input labs. */
  inputs: Array<{ resource: string; amount: number }>;
  /** Why nothing is being made (e.g. "no reagents", "waiting for a reaction lab"). */
  idle?: string;
  /** Compound the combat lab is lent for during a defense alert. */
  combat?: string;
}

/** Lab id → tick it was given a boostCreep intent: the engine keeps only one per lab per tick. */
const boostActions = new Map<string, number>();

/**
 * Claim this tick's single boostCreep intent of `lab` (upgraders and defenders both call this right
 * before boostCreep). False = another creep is being boosted there this tick: wait one tick.
 */
export function claimBoostAction(lab: StructureLab): boolean {
  if (boostActions.get(lab.id) === Game.time) return false;
  boostActions.set(lab.id, Game.time);
  if (boostActions.size > 50) for (const [id, t] of boostActions) if (t !== Game.time) boostActions.delete(id);
  return true;
}

/** Where a hauler can put a carried mineral, and how much still fits after this tick's claims. */
export interface ResourceDrop {
  target: StructureLab | Depot;
  free: number;
}

/** What the lab should hold right now (undefined = nothing: any mineral in it is emptied). */
function expectedMineral(plan: LabPlan, lab: StructureLab): ResourceConstant | undefined {
  const inputs = plan.inputs;
  if (inputs !== undefined && plan.reagents !== undefined) {
    if (lab === inputs[0]) return plan.reagents[0];
    if (lab === inputs[1]) return plan.reagents[1];
  }
  if (lab === plan.combatLab) return plan.combatCompound;
  if (lab === plan.boostLab) return plan.boostCompound;
  if (plan.reactions.includes(lab)) return plan.product;
  return undefined;
}

function sourceRemaining(plan: LabPlan, from: LabTaskSource, res: ResourceConstant): number {
  return used(from.store as AnyStore, res) - (plan.outgoing.get(`${from.id}|${res}`) ?? 0);
}

/** Terminal or storage holding the most `res` after this tick's claims. */
function richestDepot(state: RoomState, plan: LabPlan, res: ResourceConstant): { from: Depot; amount: number } | undefined {
  let best: { from: Depot; amount: number } | undefined;
  for (const d of [state.terminal, state.storage]) {
    if (d === undefined) continue;
    const amount = sourceRemaining(plan, d, res);
    if (amount > 0 && (best === undefined || amount > best.amount)) best = { from: d, amount };
  }
  return best;
}

/** Market staging from Track A's MarketManager, isolated so a bug there never stops the haulers. */
function stagingNeed(state: RoomState): { resource: ResourceConstant; amount: number } | undefined {
  try {
    return marketStagingNeed(state);
  } catch (err) {
    logError(`market staging ${state.room.name}`, err);
    return undefined;
  }
}

/** Share staging from TerminalManager, isolated so a bug there never stops the haulers. */
function shareStaging(state: RoomState): Array<{ resource: ResourceConstant; amount: number }> {
  try {
    return mineralShareStaging(state);
  } catch (err) {
    logError(`share staging ${state.room.name}`, err);
    return [];
  }
}

/**
 * Stock a boost-type lab with `compound` — only a lab that is empty or already holds it (anything
 * else is emptied first) — once it is below half, up to full, from the richer depot.
 */
function stockTask(state: RoomState, plan: LabPlan, lab: StructureLab, compound: ResourceConstant, kind: "boost" | "combat"): LabTask | undefined {
  const m = labMineral(lab);
  if (m !== undefined && m.type !== compound) return undefined;
  const have = (m?.amount ?? 0) + carriedOf(plan, compound);
  if (have >= LAB_MINERAL_CAPACITY / 2) return undefined;
  const src = richestDepot(state, plan, compound);
  if (src === undefined) return undefined;
  const amount = Math.min(LAB_MINERAL_CAPACITY - have, src.amount);
  return amount >= LAB_BOOST_MINERAL ? { key: `${kind}:${lab.id}`, kind, from: src.from, resource: compound, amount } : undefined;
}

function buildTasks(state: RoomState, plan: LabPlan): LabTask[] {
  const cfg = CONFIG.labs;
  const tasks: LabTask[] = [];
  const depot = state.terminal ?? state.storage;

  if (depot !== undefined && state.rcl >= cfg.fromRcl && state.labs.length > 0) {
    const inputs = plan.inputs;
    const isInput = (lab: StructureLab): boolean => inputs !== undefined && (lab === inputs[0] || lab === inputs[1]);
    // Emptying a lab (steps 0, 1, 3, 4) needs somewhere to put it: terminal/storage room for a full
    // lab, or the load would sit in a hauler that then does no other work.
    let depotFree = 0;
    for (const d of [state.terminal, state.storage]) {
      if (d !== undefined) depotFree += Math.max(0, (d.store.getFreeCapacity() ?? 0) - (state.deliveries.get(d.id) ?? 0));
    }
    const canEmpty = depotFree >= LAB_MINERAL_CAPACITY;

    // 0. Defense alert: the combat lab comes before everything else. A borrowed lab still holding
    //    leftover product/mineral is emptied first (top "wrong" task); only an empty lab, or one
    //    already holding the compound, is stocked.
    const combatLab = plan.combatLab;
    const combat = plan.combatCompound;
    if (combatLab !== undefined && combat !== undefined) {
      const m = labMineral(combatLab);
      if (m !== undefined && m.type !== combat) {
        if (canEmpty) tasks.push({ key: `wrong:${combatLab.id}`, kind: "wrong", from: combatLab, resource: m.type, amount: m.amount, alert: true });
      } else {
        const stock = stockTask(state, plan, combatLab, combat, "combat");
        if (stock !== undefined) tasks.push({ ...stock, alert: true });
      }
    }

    // 1. Wrong minerals out (input labs without a product are leftovers: step 4).
    for (const lab of state.labs) {
      if (!canEmpty) break;
      if (lab === combatLab && combat !== undefined) continue; // step 0
      const m = labMineral(lab);
      if (m === undefined || (isInput(lab) && plan.product === undefined)) continue;
      if (m.type !== expectedMineral(plan, lab)) {
        tasks.push({ key: `wrong:${lab.id}`, kind: "wrong", from: lab, resource: m.type, amount: m.amount });
      }
    }

    // 2. Fill input labs (only while the product is below its goal), once below half of inputFill.
    if (plan.product !== undefined && inputs !== undefined && plan.reagents !== undefined && plan.productStock < plan.productGoal) {
      for (let i = 0; i < 2; i++) {
        const lab = inputs[i];
        const r = plan.reagents[i];
        if (lab === undefined || r === undefined) continue;
        const m = labMineral(lab);
        if (m !== undefined && m.type !== r) continue; // emptied first (step 1)
        const have = (m?.amount ?? 0) + carriedOf(plan, r);
        if (have >= cfg.inputFill / 2) continue;
        const src = richestDepot(state, plan, r);
        if (src === undefined) continue;
        const amount = Math.min(cfg.inputFill - have, src.amount);
        if (amount >= LAB_REACTION_AMOUNT) tasks.push({ key: `fill:${lab.id}`, kind: "fill", from: src.from, resource: r, amount });
      }
    }

    // 3. Empty reaction labs once they hold outputEmptyAt of the product.
    if (plan.product !== undefined && canEmpty) {
      for (const lab of plan.reactions) {
        const m = labMineral(lab);
        if (m !== undefined && m.type === plan.product && m.amount >= cfg.outputEmptyAt) {
          tasks.push({ key: `output:${lab.id}`, kind: "output", from: lab, resource: m.type, amount: m.amount });
        }
      }
    }

    // 4. Product done (or none chosen): input leftovers back to terminal/storage.
    if (plan.product === undefined && inputs !== undefined && canEmpty) {
      for (const lab of inputs) {
        const m = labMineral(lab);
        if (m !== undefined) tasks.push({ key: `leftover:${lab.id}`, kind: "leftover", from: lab, resource: m.type, amount: m.amount });
      }
    }

    // 5. Boost lab: stock the compound (energy comes through the hauler energy flow).
    if (plan.boostLab !== undefined && plan.boostCompound !== undefined) {
      const stock = stockTask(state, plan, plan.boostLab, plan.boostCompound, "boost");
      if (stock !== undefined) tasks.push(stock);
    }
  }

  // 6. Mineral-share staging, 7. market staging: storage → terminal.
  const terminal = state.terminal;
  const storage = state.storage;
  if (terminal !== undefined && storage !== undefined) {
    let space = (terminal.store.getFreeCapacity() ?? 0) - (state.deliveries.get(terminal.id) ?? 0);
    let market: LabTask | undefined;
    const need = stagingNeed(state);
    if (need !== undefined && need.resource !== RESOURCE_ENERGY) {
      const amount = Math.min(need.amount - carriedOf(plan, need.resource), sourceRemaining(plan, storage, need.resource), space);
      if (amount > 0) market = { key: `market:${need.resource}`, kind: "market", from: storage, resource: need.resource, amount };
    }
    space -= market?.amount ?? 0;
    for (const share of shareStaging(state)) {
      // Market staging of the same mineral fills the same terminal: only stage the difference.
      const overlap = market !== undefined && market.resource === share.resource ? market.amount : 0;
      const amount = Math.min(share.amount - carriedOf(plan, share.resource) - overlap, sourceRemaining(plan, storage, share.resource), space);
      if (amount < MIN_SHARE_LOAD) continue;
      tasks.push({ key: `share:${share.resource}`, kind: "share", from: storage, resource: share.resource, amount });
      space -= amount;
    }
    if (market !== undefined) tasks.push(market);
  }
  return tasks;
}

/** Ordered lab/mineral tasks for the room this tick (see the header). */
export function labTasks(state: RoomState): readonly LabTask[] {
  const plan = labPlan(state);
  if (plan.tasks === undefined) {
    try {
      plan.tasks = buildTasks(state, plan);
    } catch (err) {
      logError(`lab tasks ${state.room.name}`, err);
      plan.tasks = [];
    }
  }
  return plan.tasks;
}

/** What is still up for grabs on `task` after this tick's claims (bounded by the source's stock). */
export function labTaskAvailable(state: RoomState, task: LabTask): number {
  const plan = labPlan(state);
  return Math.min(task.amount - (plan.taskClaims.get(task.key) ?? 0), sourceRemaining(plan, task.from, task.resource));
}

export function claimLabTask(state: RoomState, task: LabTask, amount: number): void {
  const plan = labPlan(state);
  plan.taskClaims.set(task.key, (plan.taskClaims.get(task.key) ?? 0) + amount);
  const k = `${task.from.id}|${task.resource}`;
  plan.outgoing.set(k, (plan.outgoing.get(k) ?? 0) + amount);
}

// ---------------------------------------------------------------------------
// Hauler deliveries (non-energy)
// ---------------------------------------------------------------------------

function labFree(plan: LabPlan, lab: StructureLab, res: ResourceConstant): number {
  const m = labMineral(lab);
  if (m !== undefined && m.type !== res) return 0;
  return LAB_MINERAL_CAPACITY - (m?.amount ?? 0) - (plan.incoming.get(lab.id) ?? 0);
}

/**
 * Where a hauler carrying `resource` should take it, best first: the combat lab (its compound,
 * during a defense alert), the input lab assigned that reagent (while a product is chosen and the
 * lab is below inputFill — it then takes the whole load), the boost lab (its compound), then
 * terminal, then storage. The hauler skips the structure its load came from whenever another
 * drop is left.
 */
export function resourceDrops(state: RoomState, resource: ResourceConstant): ResourceDrop[] {
  const plan = labPlan(state);
  const out: ResourceDrop[] = [];
  if (plan.combatLab !== undefined && plan.combatCompound === resource) {
    const free = labFree(plan, plan.combatLab, resource);
    if (free > 0) out.push({ target: plan.combatLab, free });
  }
  const inputs = plan.inputs;
  if (plan.product !== undefined && inputs !== undefined && plan.reagents !== undefined) {
    for (let i = 0; i < 2; i++) {
      const lab = inputs[i];
      if (lab === undefined || plan.reagents[i] !== resource) continue;
      if (labAmount(lab, resource) + (plan.incoming.get(lab.id) ?? 0) >= CONFIG.labs.inputFill) continue;
      const free = labFree(plan, lab, resource);
      if (free > 0) out.push({ target: lab, free });
    }
  }
  if (plan.boostLab !== undefined && plan.boostCompound === resource) {
    const free = labFree(plan, plan.boostLab, resource);
    if (free > 0) out.push({ target: plan.boostLab, free });
  }
  for (const d of [state.terminal, state.storage]) {
    if (d === undefined) continue;
    const free = (d.store.getFreeCapacity() ?? 0) - (state.deliveries.get(d.id) ?? 0) - (plan.incoming.get(d.id) ?? 0);
    if (free > 0) out.push({ target: d, free });
  }
  return out;
}

export function claimResourceDrop(state: RoomState, target: StructureLab | Depot, amount: number): void {
  const plan = labPlan(state);
  plan.incoming.set(target.id, (plan.incoming.get(target.id) ?? 0) + amount);
}

// ---------------------------------------------------------------------------
// Boosting
// ---------------------------------------------------------------------------

/**
 * Boost-type lab energy for this tick: of the serving boost-type labs (combat lab first, then the
 * boost lab), the first whose refill is due — per lab, a refill starts below half and runs until
 * BOOST_REFILL_UNTIL (90 %), so every hauler that withdrew from storage for it can still deliver
 * and there are no small top-ups. No refill due: the first serving lab with need 0. Computed once
 * per tick (consistent for every hauler) and isolated like the plan.
 */
function boostEnergy(state: RoomState): { lab: StructureLab | undefined; need: number } {
  const plan = labPlan(state);
  if (plan.energy !== undefined) return plan.energy;
  const name = state.room.name;
  let energy: { lab: StructureLab | undefined; need: number } = { lab: undefined, need: 0 };
  try {
    const labs: StructureLab[] = [];
    if (plan.combatLab !== undefined) labs.push(plan.combatLab);
    if (plan.boostLab !== undefined) labs.push(plan.boostLab);
    if (labs.length === 0) {
      refilling.delete(name);
    } else {
      let set = refilling.get(name);
      if (set === undefined) {
        set = new Set();
        refilling.set(name, set);
      }
      for (const id of set) if (!labs.some((l) => l.id === id)) set.delete(id);
      energy = { lab: labs[0], need: 0 };
      for (const lab of labs) {
        const e = lab.store.getUsedCapacity(RESOURCE_ENERGY);
        if (e < LAB_ENERGY_CAPACITY / 2) set.add(lab.id);
        else if (e >= BOOST_REFILL_UNTIL) set.delete(lab.id);
        if (energy.need === 0 && set.has(lab.id)) energy = { lab, need: LAB_ENERGY_CAPACITY - e };
      }
    }
  } catch (err) {
    logError(`boost energy ${name}`, err);
    energy = { lab: undefined, need: 0 };
  }
  plan.energy = energy;
  return energy;
}

/**
 * The boost-type lab (combat lab during a defense alert, else the upgrade boost lab) whose energy
 * refill is due; when none is, the first one serving (its boostEnergyNeed is then 0). Undefined
 * when neither serves.
 */
export function activeBoostLab(state: RoomState): StructureLab | undefined {
  return boostEnergy(state).lab;
}

/**
 * Energy activeBoostLab wants this tick: up to full once its refill is due (started below half,
 * runs to 90 %), else 0.
 */
export function boostEnergyNeed(state: RoomState): number {
  return boostEnergy(state).need;
}

/**
 * Upgraders: the boost lab and how many of the caller's `parts` unboosted WORK parts it can boost
 * with the compound and energy left after this tick's reservations — at least half of them, else
 * undefined (not worth the walk). The amounts are reserved for the caller this tick.
 */
export function reserveUpgradeBoost(state: RoomState, parts: number): { lab: StructureLab; parts: number } | undefined {
  const plan = labPlan(state);
  const lab = plan.boostLab;
  const compound = plan.boostCompound;
  if (lab === undefined || compound === undefined || parts <= 0) return undefined;
  const mineral = labAmount(lab, compound) - plan.boostClaims.mineral;
  const energy = lab.store.getUsedCapacity(RESOURCE_ENERGY) - plan.boostClaims.energy;
  const n = Math.min(parts, Math.floor(mineral / LAB_BOOST_MINERAL), Math.floor(energy / LAB_BOOST_ENERGY));
  if (n < Math.ceil(parts / 2)) return undefined;
  plan.boostClaims.mineral += LAB_BOOST_MINERAL * n;
  plan.boostClaims.energy += LAB_BOOST_ENERGY * n;
  return { lab, parts: n };
}

/**
 * Defenders (Phase 7): the combat boost lab and how many of the caller's `parts` unboosted parts of
 * `kind` it can boost right now with the compound and energy left after this tick's reservations
 * (LAB_BOOST_MINERAL / LAB_BOOST_ENERGY per part) — at least half of them, else undefined: while the
 * lab doesn't yet hold enough (still being emptied or stocked, or stocked for another kind),
 * defenders never wait for a boost during an attack. Reserved for the caller this tick.
 */
export function reserveCombatBoost(state: RoomState, kind: CombatBoostKind, parts: number): { lab: StructureLab; parts: number } | undefined {
  const plan = labPlan(state);
  const lab = plan.combatLab;
  const compound = plan.combatCompound;
  if (lab === undefined || compound === undefined || plan.combatKind !== kind || parts <= 0) return undefined;
  // labAmount is 0 while the lab still holds anything else.
  const mineral = labAmount(lab, compound) - plan.combatClaims.mineral;
  const energy = lab.store.getUsedCapacity(RESOURCE_ENERGY) - plan.combatClaims.energy;
  const n = Math.min(parts, Math.floor(mineral / LAB_BOOST_MINERAL), Math.floor(energy / LAB_BOOST_ENERGY));
  if (n < Math.ceil(parts / 2)) return undefined;
  plan.combatClaims.mineral += LAB_BOOST_MINERAL * n;
  plan.combatClaims.energy += LAB_BOOST_ENERGY * n;
  return { lab, parts: n };
}

// ---------------------------------------------------------------------------
// Reactions
// ---------------------------------------------------------------------------

/** Per-room step (profiled as "labs"). */
export function runLabs(room: Room): void {
  const state = getRoomState(room);
  if (state.rcl < CONFIG.labs.fromRcl) {
    statuses.delete(room.name);
    return;
  }
  if (state.labs.length === 0) {
    const sites = state.sites.filter((s) => s.structureType === STRUCTURE_LAB).length;
    const floor = CONFIG.labs.buildMinStorage;
    const idle = state.terminal === undefined ? "waiting for terminal"
      : constructionProject(state)?.structureType === STRUCTURE_LAB ? "building labs"
      : storageEnergy(state) < floor ? `waiting for storage (${floor / 1000}k)`
      : sites > 0 ? "lab construction paused" : "waiting for lab sites";
    statuses.set(room.name, { tick: Game.time, labs: 0, reacting: 0, inputs: [], idle });
    return;
  }
  const plan = labPlan(state);
  const { inputs, reagents, product } = plan;

  let reacting = 0;
  let reactionError: number | undefined;
  if (inputs !== undefined && reagents !== undefined && product !== undefined) {
    // Each reaction takes LAB_REACTION_AMOUNT from both inputs: track what is left this tick.
    let left0 = labAmount(inputs[0], reagents[0]);
    let left1 = labAmount(inputs[1], reagents[1]);
    for (const lab of plan.reactions) {
      if (left0 < LAB_REACTION_AMOUNT || left1 < LAB_REACTION_AMOUNT) break;
      if (lab.cooldown > 0) continue;
      const m = labMineral(lab);
      if (m !== undefined && (m.type !== product || m.amount + LAB_REACTION_AMOUNT > LAB_MINERAL_CAPACITY)) continue;
      const rc = lab.runReaction(inputs[0], inputs[1]);
      if (rc === OK) {
        reacting++;
        count(room.name, "rx");
        left0 -= LAB_REACTION_AMOUNT;
        left1 -= LAB_REACTION_AMOUNT;
      } else {
        reactionError = rc;
      }
    }
  }

  const status: LabStatus = { tick: Game.time, labs: state.labs.length, reacting, inputs: [] };
  if (product !== undefined) status.product = product;
  for (const lab of inputs ?? []) {
    const m = labMineral(lab);
    if (m !== undefined) status.inputs.push({ resource: m.type, amount: m.amount });
  }
  if (plan.idle !== undefined) status.idle = plan.idle;
  else if (reacting === 0 && reagents !== undefined && inputs !== undefined) {
    const missing = reagents.filter((res, i) => {
      const input = inputs[i];
      return input === undefined || labAmount(input, res) < LAB_REACTION_AMOUNT;
    });
    status.idle = missing.length > 0 ? `waiting for ${missing.join(" + ")} delivery`
      : reactionError !== undefined ? `reaction error ${reactionError}`
      : plan.reactions.every((l) => l.cooldown > 0) ? "cooldown" : "waiting for output space";
  }
  if (plan.combatCompound !== undefined) status.combat = plan.combatCompound;
  statuses.set(room.name, status);
}

/** Latest status for the HUD (undefined when stale or the room has no labs). */
export function labStatus(roomName: string): LabStatus | undefined {
  const s = statuses.get(roomName);
  if (s === undefined || Game.time - s.tick > 1) return undefined;
  return s;
}
