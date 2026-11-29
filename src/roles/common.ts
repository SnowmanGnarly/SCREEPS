// Shared creep behaviours: the working/gathering state flip, energy acquisition, delivery.
// Target choice is re-evaluated each tick from the cached room snapshot (cheap), and every
// choice is claimed in the snapshot so creeps that run later this tick pick something else.

import { CONFIG } from "../config";
import {
  availableEnergy,
  claimDelivery,
  claimPickup,
  type EnergyPile,
  type EnergyStore,
  freeCapacity,
  getRoomState,
  isBootstrap,
  type RoomState,
  storageEnergy,
  terminalEnergy,
} from "../kernel/roomState";
import { destUnreachable, travelBlocked, travelTo } from "../utils/movement";

export type Sink =
  | StructureSpawn
  | StructureExtension
  | StructureTower
  | StructureStorage
  | StructureContainer
  | StructureLink
  | StructureTerminal
  | Creep;

/**
 * Terminal energy the room wants to keep (haulers top up to it, and never take below it):
 *   storage ≥ stockWhenStorageAbove → energyTarget (stock it; haulers deliver before storage)
 *   storage < receiverBelow         → 0 (a receiving room: move everything into storage/core)
 *   in between                      → energyTarget for taking, but no topping up (hysteresis)
 */
function terminalKeep(state: RoomState): number {
  return storageEnergy(state) < CONFIG.terminal.receiverBelow ? 0 : CONFIG.terminal.energyTarget;
}

/**
 * Energy haulers should still put into the terminal (0 = none). It sits ahead of storage in the
 * delivery chain and is capped at exactly what reaches energyTarget.
 */
export function terminalShortfall(state: RoomState): number {
  const t = state.terminal;
  if (t === undefined || storageEnergy(state) < CONFIG.terminal.stockWhenStorageAbove) return 0;
  const incoming = state.deliveries.get(t.id) ?? 0;
  const short = CONFIG.terminal.energyTarget - terminalEnergy(state) - incoming;
  return Math.max(0, Math.min(short, freeCapacity(state, t)));
}

/**
 * Terminal energy haulers should take out (e.g. energy received from another room). A stocked
 * terminal is only drained once it is drainDeadband above its target, and only down to the
 * target — together with the capped stocking above, a load can never bounce in and out.
 */
export function terminalExcess(state: RoomState): number {
  const t = state.terminal;
  if (t === undefined) return 0;
  const keep = terminalKeep(state);
  const available = availableEnergy(state, t);
  if (keep > 0 && available <= keep + CONFIG.terminal.drainDeadband) return 0;
  return Math.max(0, available - keep);
}

/** Flip the working flag when empty/full. Returns the (possibly new) state. */
export function updateWorking(creep: Creep): boolean {
  const working = creep.memory.working === true;
  if (working && creep.store.getUsedCapacity(RESOURCE_ENERGY) === 0) creep.memory.working = false;
  else if (!working && creep.store.getFreeCapacity(RESOURCE_ENERGY) === 0) creep.memory.working = true;
  return creep.memory.working === true;
}

export function hasEnergy(creep: Creep): boolean {
  return creep.store.getUsedCapacity(RESOURCE_ENERGY) > 0;
}

export function closest<T extends RoomObject>(creep: Creep, list: readonly T[]): T | undefined {
  let best: T | undefined;
  let bestRange = Infinity;
  for (const t of list) {
    const r = creep.pos.getRangeTo(t);
    if (r < bestRange) {
      best = t;
      bestRange = r;
    }
  }
  return best;
}

export function stateOf(creep: Creep): RoomState {
  return getRoomState(creep.room);
}

// ---------------------------------------------------------------------------
// Acquisition
// ---------------------------------------------------------------------------

/** Pick up / withdraw from `target`, walking there first. Claims what we expect to take. */
/**
 * Pick up / withdraw from `target`, walking there first. Claims what we expect to take.
 * `limit` caps a withdrawal (e.g. only a terminal's excess); pickups always take what fits.
 */
export function takeFrom(creep: Creep, state: RoomState, target: EnergyPile | EnergyStore, limit?: number): void {
  const free = creep.store.getFreeCapacity(RESOURCE_ENERGY);
  const amount = limit === undefined ? free : Math.min(free, limit);
  claimPickup(state, target.id, amount);
  if (!creep.pos.isNearTo(target)) {
    travelTo(creep, target, 1);
    return;
  }
  if ("amount" in target) creep.pickup(target);
  else if (limit === undefined) creep.withdraw(target, RESOURCE_ENERGY);
  else if (amount > 0) creep.withdraw(target, RESOURCE_ENERGY, amount);
}

/**
 * Like `closest`, skipping targets this creep just found unreachable (travelTo back-off) and
 * targets any creep found walled in by structures/terrain.
 */
export function closestReachable<T extends RoomObject>(creep: Creep, list: readonly T[], range = 1): T | undefined {
  return closest(
    creep,
    list.filter((t) => !travelBlocked(creep, t, range) && !destUnreachable(t, range)),
  );
}

export function bestPile(creep: Creep, state: RoomState): EnergyPile | undefined {
  return closestReachable(
    creep,
    state.piles.filter((p) => availableEnergy(state, p) >= CONFIG.economy.pickupMin),
  );
}

/** Harvest the nearest source that still has energy. */
export function harvestNearest(creep: Creep, state: RoomState): boolean {
  const source = closest(
    creep,
    state.sources.filter((s) => s.energy > 0),
  );
  if (source === undefined) return false;
  if (creep.pos.isNearTo(source)) creep.harvest(source);
  else travelTo(creep, source, 1);
  return true;
}

/**
 * Direct harvesting is a bootstrap fallback for upgraders/builders: allowed at RCL 1, and at
 * higher RCL only while no source container has been built yet (otherwise nobody could fund
 * the containers themselves — RCL 2 arrives long before a 5000-energy container is done).
 */
export function mayHarvestDirectly(state: RoomState): boolean {
  return state.rcl <= 1 || isBootstrap(state);
}

export interface GatherOptions {
  /** Upgraders: take from the controller container first (others never touch it). */
  preferController?: boolean;
}

/**
 * Energy for upgraders and builders: controller container (upgraders) → storage/containers →
 * dropped piles → direct harvest (bootstrap only). Returns false if there was nothing to do.
 */
export function gatherEnergy(creep: Creep, opts: GatherOptions = {}): boolean {
  const state = stateOf(creep);
  const min = Math.min(CONFIG.economy.withdrawMin, creep.store.getFreeCapacity(RESOURCE_ENERGY));
  const cc = state.controllerContainer;

  if (opts.preferController === true && cc !== undefined && availableEnergy(state, cc) >= min && !travelBlocked(creep, cc) && !destUnreachable(cc)) {
    takeFrom(creep, state, cc);
    return true;
  }

  const stores: EnergyStore[] = [];
  if (state.storage !== undefined) stores.push(state.storage);
  for (const c of state.containers) if (c !== cc) stores.push(c);
  const store = closestReachable(
    creep,
    stores.filter((s) => availableEnergy(state, s) >= min),
  );
  if (store !== undefined) {
    takeFrom(creep, state, store);
    return true;
  }

  const pile = bestPile(creep, state);
  if (pile !== undefined) {
    takeFrom(creep, state, pile);
    return true;
  }

  if (mayHarvestDirectly(state)) return harvestNearest(creep, state);
  return false;
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

/** Deliver to `target`, walking there first. `limit` caps the amount (e.g. a terminal's shortfall). */
export function giveTo(creep: Creep, state: RoomState, target: Sink, limit = Infinity): void {
  const amount = Math.min(creep.store.getUsedCapacity(RESOURCE_ENERGY), freeCapacity(state, target), limit);
  if (amount <= 0) return;
  claimDelivery(state, target.id, amount);
  if (creep.pos.isNearTo(target)) creep.transfer(target, RESOURCE_ENERGY, amount);
  else travelTo(creep, target, 1);
}

/**
 * Towers refill below CONFIG.economy.towerRefillBelow normally, and whenever they have any room
 * while hostiles are in the room. Pass `claims: false` to ignore this tick's delivery claims.
 */
export function towerNeedsEnergy(state: RoomState, t: StructureTower, claims = true): boolean {
  const free = claims ? freeCapacity(state, t) : t.store.getFreeCapacity(RESOURCE_ENERGY);
  if (free <= 0) return false;
  if (state.hostiles.length > 0) return true;
  return t.store.getUsedCapacity(RESOURCE_ENERGY) < t.store.getCapacity(RESOURCE_ENERGY) * CONFIG.economy.towerRefillBelow;
}

/** Controller container is low enough that haulers top it up before storage. */
export function controllerContainerLow(cc: StructureContainer): boolean {
  return cc.store.getUsedCapacity(RESOURCE_ENERGY) < cc.store.getCapacity(RESOURCE_ENERGY) * CONFIG.storage.controllerContainerRefillBelow;
}

/**
 * Energy the spawn, extensions, towers and (when low) the controller container still need —
 * everything that ranks ahead of storage in the delivery chain. Ignores this tick's claims.
 */
export function sinkDeficit(state: RoomState): number {
  // Per structure, skipping sinks found walled in: storage must never be drawn for energy that
  // no hauler can deliver (it would just be carried back into storage).
  let need = 0;
  for (const s of state.spawns) if (!destUnreachable(s)) need += s.store.getFreeCapacity(RESOURCE_ENERGY);
  for (const e of state.extensions) if (!destUnreachable(e)) need += e.store.getFreeCapacity(RESOURCE_ENERGY);
  for (const t of state.towers) {
    if (towerNeedsEnergy(state, t, false) && !destUnreachable(t)) need += t.store.getFreeCapacity(RESOURCE_ENERGY);
  }
  const cc = state.controllerContainer;
  if (cc !== undefined && controllerContainerLow(cc) && !destUnreachable(cc)) need += cc.store.getFreeCapacity(RESOURCE_ENERGY);
  return need;
}

export interface DeliverOptions {
  /** Fall through to storage once everything ranked ahead of it is full. */
  storage?: boolean;
  /** Fall through to the controller container, then upgrader creeps. */
  upgraders?: boolean;
}

function deliverToTowers(creep: Creep, state: RoomState): boolean {
  const tower = closestReachable(
    creep,
    state.towers.filter((t) => towerNeedsEnergy(state, t)),
  );
  if (tower === undefined) return false;
  giveTo(creep, state, tower);
  return true;
}

/**
 * Deliver in priority order:
 *   spawn + extensions → towers → controller container (while low) → storage →
 *   controller container → upgrader creeps
 * With hostiles in the room, towers jump to the front. Every sink ahead of storage is also in
 * `sinkDeficit`, so a hauler that just withdrew from storage always has a real target and
 * never bounces its load straight back. Returns false if every allowed sink is full.
 */
export function deliverToSinks(creep: Creep, opts: DeliverOptions = {}): boolean {
  const state = stateOf(creep);
  const underThreat = state.hostiles.length > 0;
  if (underThreat && deliverToTowers(creep, state)) return true;

  const core: Array<StructureSpawn | StructureExtension> = [];
  for (const s of state.spawns) if (freeCapacity(state, s) > 0) core.push(s);
  for (const e of state.extensions) if (freeCapacity(state, e) > 0) core.push(e);
  const coreTarget = closestReachable(creep, core);
  if (coreTarget !== undefined) {
    giveTo(creep, state, coreTarget);
    return true;
  }

  if (!underThreat && deliverToTowers(creep, state)) return true;

  const cc = state.controllerContainer;
  if (opts.upgraders === true && cc !== undefined && controllerContainerLow(cc) && freeCapacity(state, cc) > 0) {
    giveTo(creep, state, cc);
    return true;
  }

  // Terminal stock (healthy rooms only). Not part of sinkDeficit: storage is never drawn for it.
  if (opts.storage === true && state.terminal !== undefined && terminalShortfall(state) > 0) {
    giveTo(creep, state, state.terminal, terminalShortfall(state));
    return true;
  }

  if (opts.storage === true && state.storage !== undefined && freeCapacity(state, state.storage) > 0 &&
    !travelBlocked(creep, state.storage) && !destUnreachable(state.storage)) {
    giveTo(creep, state, state.storage);
    return true;
  }

  if (opts.upgraders === true) {
    if (cc !== undefined && freeCapacity(state, cc) > 0) {
      giveTo(creep, state, cc);
      return true;
    }
    const upgraders = state.room
      .find(FIND_MY_CREEPS)
      .filter((c) => c.memory.role === "upgrader" && !c.spawning && freeCapacity(state, c) > 0);
    const up = closest(creep, upgraders);
    if (up !== undefined) {
      giveTo(creep, state, up);
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Spending
// ---------------------------------------------------------------------------

export function upgrade(creep: Creep): void {
  const ctl = creep.room.controller;
  if (ctl === undefined || !ctl.my) return;
  if (creep.pos.inRangeTo(ctl, 3)) creep.upgradeController(ctl);
  else travelTo(creep, ctl, 3);
}
