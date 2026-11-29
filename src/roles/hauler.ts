// Hauler: moves energy from dropped piles, source containers, storage and the hub link to where
// it is needed, and does all lab/mineral carrying (LabManager tasks) and factory/power-spawn
// carrying (EndgameManager tasks).
//
//   cargo:   a hauler holding any non-energy resource deals with it first: an endgame supply load
//            (heap supply note) into its factory / power spawn; otherwise into the input/boost
//            lab that takes it, else the terminal (if it has room), else storage (LabManager
//            resourceDrops), skipping the structure the load came from while another drop is
//            left. Nothing in Memory: decided from the creep's store (+ heap origin/supply notes).
//   gather:  storage (only while something ahead of storage still needs energy that no loaded
//            hauler is already carrying — the hub link and the boost lab included, see below) →
//            terminal excess → hub link (while the controller link isn't low) → lab/mineral task
//            (empty haulers only, once the storage draw is covered; LabManager labTasks with
//            per-tick claims) → factory/power-spawn task (same conditions, after the lab tasks;
//            EndgameManager endgameTasks with per-tick claims) → piles → fullest source container
//            → idle. One designated lab hauler (2+ haulers, no hostiles) takes lab/mineral tasks
//            before everything else. Never takes from the controller container, the controller
//            link or source links.
//   deliver: endgame energy supply load (supply note) → exactly that factory / power spawn.
//            Otherwise (or once the noted target can't take it: the note is dropped):
//            hub link (only while it must feed the controller link) → [towers first under attack]
//            spawn + extensions → towers → controller container (while low) → boost lab (while
//            boosting) → terminal (stocking) → storage → controller container → upgraders.
//
// Without a storage (RCL < 4) this is the Phase 2 flow. With one, source containers are emptied
// into storage whenever the core is satisfied, and storage feeds the core back — including
// when every source container happens to be empty.
//
// Links (RCL 5+, see LinkManager): harvesters fill source links, which send to the controller
// link when it runs low and to the hub link otherwise; haulers carry the hub link's energy into
// storage. When the controller link is low, no source link is ready to refill it and the hub link
// holds too little to send, the hub link needs energy instead: that need joins the storage draw
// and loaded haulers serve it before anything else (unless towers need energy under attack), so
// a storage withdrawal made for it is never bounced back into storage. The two hub-link steps
// never overlap: emptying it requires the controller link not to be low, filling it requires low.
//
// Boost lab (RCL 6+, see LabManager): while a boost compound is stocked, its energy need (refill
// to full once below half) joins the storage draw too, and it ranks ahead of storage in delivery,
// so that withdrawal can't bounce either. Its compound is a lab task.
//
// Factory / power spawn (RCL 7–8, see EndgameManager): not part of the storage draw, and only
// taken once it is covered. Supply tasks withdraw an explicit amount and leave a heap supply note
// (target + resource), so the load — energy included — goes straight to its target and never back
// into the terminal/storage it came from. An energy supply load flips the hauler to working at
// once and doesn't count as sink energy in the draw. Collected bars/leftovers are cargo
// (deliverCargo: terminal, else storage — never the factory); collected energy is a normal load.

import { CONFIG } from "../config";
import { creepsOf } from "../kernel/creepIndex";
import {
  claimEndgameDrop,
  claimEndgameTask,
  clearSupplyNote,
  endgameDropRoom,
  endgameTaskAvailable,
  endgameTasks,
  setSupplyNote,
  supplyNote,
  sweepSupplyNotes,
} from "../kernel/EndgameManager";
import {
  activeBoostLab,
  boostEnergyNeed,
  claimLabTask,
  claimResourceDrop,
  labTaskAvailable,
  labTasks,
  type LabTask,
  resourceDrops,
} from "../kernel/LabManager";
import { controllerLinkLow, hubLinkNeed } from "../kernel/LinkManager";
import { availableEnergy, claimDelivery, freeCapacity, type RoomState } from "../kernel/roomState";
import { destUnreachable, travelBlocked, travelTo } from "../utils/movement";
import { count } from "../utils/telemetry";
import {
  bestPile,
  controllerContainerLow,
  deliverToSinks,
  giveTo,
  hasEnergy,
  sinkDeficit,
  stateOf,
  takeFrom,
  terminalExcess,
  towerNeedsEnergy,
  updateWorking,
} from "./common";

/** Per room, per tick: energy that still has to come out of storage. Heap only. */
const draws = new Map<string, { tick: number; remaining: number }>();

/**
 * Hauler name → id of the structure its current mineral load was withdrawn from. Heap only (lost
 * on a global reset, which merely drops the preference); cleared once the hauler holds no cargo.
 */
const cargoOrigin = new Map<string, string>();

function sweepCargoOrigins(): void {
  if (Game.time % 100 !== 0) return;
  for (const name of cargoOrigin.keys()) if (!(name in Game.creeps)) cargoOrigin.delete(name);
  sweepSupplyNotes();
}

/** Carries energy for the factory / power spawn (endgame supply note): not energy for the sinks. */
function carriesEndgameEnergy(creep: Creep): boolean {
  return supplyNote(creep.name)?.resource === RESOURCE_ENERGY;
}

/** The active boost lab's energy need, unless no creep can reach it. */
function boostLabDraw(state: RoomState): number {
  const lab = activeBoostLab(state);
  return lab !== undefined && !destUnreachable(lab) ? boostEnergyNeed(state) : 0;
}

function storageDraw(state: RoomState): { tick: number; remaining: number } {
  const name = state.room.name;
  const cached = draws.get(name);
  if (cached !== undefined && cached.tick === Game.time) return cached;

  // Everything ahead of storage in delivery: core/towers/controller container, plus the hub link
  // while it has to feed the controller link (haulers deliver there first) and the boost lab.
  let remaining = sinkDeficit(state) + hubLinkNeed(state) + boostLabDraw(state);
  // Loaded haulers deliver to these sinks before anything else: don't fetch that energy twice.
  // (Endgame supply loads excepted: they go to the factory / power spawn.)
  for (const h of creepsOf(name)?.byRole.get("hauler") ?? []) {
    if (h.memory.working === true && !carriesEndgameEnergy(h)) remaining -= h.store.getUsedCapacity(RESOURCE_ENERGY);
  }
  const draw = { tick: Game.time, remaining };
  draws.set(name, draw);
  return draw;
}

/**
 * The room's designated lab hauler: with 2+ haulers home in the room, the one with the lowest name
 * does lab/mineral tasks before energy work — otherwise a room that spawns all the time (the storage
 * draw never covered) would never stock its labs. The others stay on energy. While hostiles are in
 * the room it only takes defense-alert tasks (stocking the combat boost lab); see gather().
 */
function isLabHauler(creep: Creep, state: RoomState): boolean {
  if (creep.room.name !== creep.memory.home) return false;
  let first: Creep | undefined;
  let count = 0;
  for (const h of creepsOf(state.room.name)?.byRole.get("hauler") ?? []) {
    if (h.spawning || h.room.name !== state.room.name) continue;
    count++;
    if (first === undefined || h.name < first.name) first = h;
  }
  return count >= 2 && first === creep;
}

/**
 * Lab/mineral work for an empty hauler: the first LabManager task with something left after this
 * tick's claims. The load's destination is decided again on delivery (deliverCargo).
 */
function takeLabTask(creep: Creep, state: RoomState, only?: (task: LabTask) => boolean): boolean {
  const free = creep.store.getFreeCapacity();
  if (free <= 0) return false;
  for (const task of labTasks(state)) {
    if (only !== undefined && !only(task)) continue;
    const available = labTaskAvailable(state, task);
    if (available <= 0 || travelBlocked(creep, task.from) || destUnreachable(task.from)) continue;
    const amount = Math.min(available, free);
    claimLabTask(state, task, amount);
    if (!creep.pos.isNearTo(task.from)) travelTo(creep, task.from, 1);
    else if (creep.withdraw(task.from, task.resource, amount) === OK) cargoOrigin.set(creep.name, task.from.id);
    return true;
  }
  return false;
}

/**
 * Factory / power-spawn work for an empty hauler: the first EndgameManager task with something
 * left after this tick's claims. A supply load gets a heap note (target + resource) so delivery
 * takes it exactly there; an energy load (supply, or factory leftovers) is delivered next tick
 * even though it usually doesn't fill the hauler.
 */
function takeEndgameTask(creep: Creep, state: RoomState): boolean {
  const free = creep.store.getFreeCapacity();
  if (free <= 0) return false;
  for (const task of endgameTasks(state)) {
    const available = endgameTaskAvailable(state, task);
    if (available <= 0 || travelBlocked(creep, task.from) || destUnreachable(task.from)) continue;
    if (task.to !== undefined && destUnreachable(task.to)) continue;
    const amount = Math.min(available, free);
    claimEndgameTask(state, task, amount);
    if (!creep.pos.isNearTo(task.from)) {
      travelTo(creep, task.from, 1);
    } else if (creep.withdraw(task.from, task.resource, amount) === OK) {
      if (task.to !== undefined) setSupplyNote(creep.name, task.to.id, task.resource);
      else clearSupplyNote(creep.name);
      if (task.resource === RESOURCE_ENERGY) creep.memory.working = true;
      else cargoOrigin.set(creep.name, task.from.id);
    }
    return true;
  }
  return false;
}

function gather(creep: Creep): boolean {
  const state = stateOf(creep);
  const min = CONFIG.economy.withdrawMin;

  // Labs / minerals first for the designated lab hauler (empty store only: never mix a mineral
  // into an energy load).
  const empty = creep.store.getUsedCapacity() === 0;
  // Under attack the designated lab hauler only stocks the combat lab; everything else waits.
  const alertOnly = state.hostiles.length > 0 ? (t: LabTask): boolean => t.alert === true : undefined;
  if (empty && isLabHauler(creep, state) && takeLabTask(creep, state, alertOnly)) {
    count(creep.memory.home, "hl");
    return true;
  }

  const storage = state.storage;
  if (storage !== undefined && availableEnergy(state, storage) >= min && !travelBlocked(creep, storage) && !destUnreachable(storage)) {
    const draw = storageDraw(state);
    if (draw.remaining > 0) {
      draw.remaining -= creep.store.getFreeCapacity(RESOURCE_ENERGY);
      takeFrom(creep, state, storage);
      return true;
    }
  }

  // Terminal energy above what the room keeps there (e.g. received from another room) goes back
  // into the core/storage. Only the excess is withdrawn, so the terminal never drops below its
  // target and delivery can't hand the load straight back (terminalShortfall stays 0).
  const excess = state.terminal !== undefined ? terminalExcess(state) : 0;
  if (state.terminal !== undefined && excess >= min && !travelBlocked(creep, state.terminal) && !destUnreachable(state.terminal)) {
    takeFrom(creep, state, state.terminal, excess);
    return true;
  }

  // Hub link → storage (source-link energy arriving next to the storage). Not while the
  // controller link is low: then the hub link is what refills it.
  const hub = state.hubLink;
  if (hub !== undefined && !controllerLinkLow(state) && availableEnergy(state, hub) >= min && !travelBlocked(creep, hub) && !destUnreachable(hub)) {
    takeFrom(creep, state, hub);
    return true;
  }

  // Labs / minerals for the other haulers: only with an empty store and once no energy the core
  // needs is still waiting on a storage withdrawal (e.g. storage ran dry).
  if (empty && storageDraw(state).remaining <= 0 && takeLabTask(creep, state)) {
    count(creep.memory.home, "hl");
    return true;
  }

  // Factory / power spawn: after the lab tasks, on the same conditions (below every energy sink).
  if (empty && storageDraw(state).remaining <= 0 && takeEndgameTask(creep, state)) {
    count(creep.memory.home, "he");
    return true;
  }

  const pile = bestPile(creep, state);
  if (pile !== undefined) {
    takeFrom(creep, state, pile);
    return true;
  }

  let fullest: StructureContainer | undefined;
  let most = min - 1;
  for (const c of state.sourceContainers.values()) {
    if (travelBlocked(creep, c) || destUnreachable(c)) continue;
    const e = availableEnergy(state, c);
    if (e > most) {
      fullest = c;
      most = e;
    }
  }
  if (fullest !== undefined) {
    takeFrom(creep, state, fullest);
    return true;
  }
  return false;
}

/** Nothing to pick up: wait next to the fullest source container so the next load is close. */
function idle(creep: Creep): void {
  const state = stateOf(creep);
  let best: StructureContainer | undefined;
  for (const c of state.sourceContainers.values()) {
    if (best === undefined || c.store.getUsedCapacity(RESOURCE_ENERGY) > best.store.getUsedCapacity(RESOURCE_ENERGY)) {
      best = c;
    }
  }
  if (best !== undefined) travelTo(creep, best, 2);
  else if (state.storage !== undefined) travelTo(creep, state.storage, 2);
}

/** First non-energy resource in the creep's store. */
function nonEnergyCargo(creep: Creep): ResourceConstant | undefined {
  // Object.keys, not for..in: the Store prototype's methods are enumerable.
  for (const key of Object.keys(creep.store)) {
    const type = key as ResourceConstant;
    if (type !== RESOURCE_ENERGY && creep.store.getUsedCapacity(type) > 0) return type;
  }
  return undefined;
}

/**
 * Deliver a carried mineral (one resource type per tick) where LabManager says it belongs —
 * never back into the structure it came from while any other drop is left.
 */
function deliverCargo(creep: Creep, state: RoomState, type: ResourceConstant): void {
  const origin = cargoOrigin.get(creep.name);
  const drops = resourceDrops(state, type).filter((d) => !travelBlocked(creep, d.target) && !destUnreachable(d.target));
  const drop = drops.find((d) => d.target.id !== origin) ?? drops[0];
  if (drop === undefined) {
    // Terminal and storage full (or unreachable): hold the load near the core.
    const anchor = state.storage ?? state.terminal ?? state.spawns[0];
    if (anchor !== undefined) travelTo(creep, anchor, 2);
    return;
  }
  const amount = Math.min(creep.store.getUsedCapacity(type), drop.free);
  claimResourceDrop(state, drop.target, amount);
  if (creep.pos.isNearTo(drop.target)) creep.transfer(drop.target, type, amount);
  else travelTo(creep, drop.target, 1);
}

/**
 * Active boost lab that wants energy (below half, the same rule as its storage draw) with room left
 * after this tick's claims, if this creep can reach it. No small top-ups: those would only detour
 * haulers that are on their way to storage.
 */
function boostLabWanting(creep: Creep, state: RoomState): StructureLab | undefined {
  const lab = activeBoostLab(state);
  if (lab === undefined || boostEnergyNeed(state) <= 0 || freeCapacity(state, lab) <= 0) return undefined;
  if (travelBlocked(creep, lab) || destUnreachable(lab)) return undefined;
  return lab;
}

function giveLabEnergy(creep: Creep, state: RoomState, lab: StructureLab): void {
  const amount = Math.min(creep.store.getUsedCapacity(RESOURCE_ENERGY), freeCapacity(state, lab));
  if (amount <= 0) return;
  claimDelivery(state, lab.id, amount);
  if (creep.pos.isNearTo(lab)) creep.transfer(lab, RESOURCE_ENERGY, amount);
  else travelTo(creep, lab, 1);
}

/**
 * An endgame supply load goes exactly to its noted factory / power spawn, so it can't bounce back
 * into the terminal/storage it came from. Returns false — dropping the note for good — when the
 * hauler holds no such load or the target is gone, full for it or walled in: the caller then
 * delivers normally (energy: deliver(), minerals/power: deliverCargo with the origin note).
 */
function deliverSupply(creep: Creep, state: RoomState, resource: ResourceConstant): boolean {
  const note = supplyNote(creep.name);
  if (note === undefined || note.resource !== resource) return false;
  const target = Game.getObjectById(note.target);
  const room = target !== null ? endgameDropRoom(state, target, resource) : 0;
  if (target === null || room <= 0 || destUnreachable(target)) {
    clearSupplyNote(creep.name);
    return false;
  }
  const amount = Math.min(creep.store.getUsedCapacity(resource), room);
  claimEndgameDrop(state, target, resource, amount);
  if (creep.pos.isNearTo(target)) creep.transfer(target, resource, amount);
  else travelTo(creep, target, 1);
  return true;
}

/**
 * Hub link first while it must feed the controller link (it is in the storage draw, so this is
 * where a storage withdrawal made for it goes). Under attack with a tower short of energy the
 * towers come first; deliverToSinks serves them, which still isn't storage. While the boost lab
 * wants energy it slots in right after the controller container (also in the storage draw).
 */
function deliver(creep: Creep): void {
  const state = stateOf(creep);
  const hub = state.hubLink;
  if (hub !== undefined && hubLinkNeed(state) > 0 && freeCapacity(state, hub) > 0) {
    const towersFirst = state.hostiles.length > 0 && state.towers.some((t) => towerNeedsEnergy(state, t));
    if (!towersFirst) {
      giveTo(creep, state, hub);
      return;
    }
  }

  const lab = boostLabWanting(creep, state);
  if (lab !== undefined) {
    if (deliverToSinks(creep)) return; // [towers under attack] → spawn + extensions → towers
    const cc = state.controllerContainer;
    if (cc !== undefined && controllerContainerLow(cc) && freeCapacity(state, cc) > 0) giveTo(creep, state, cc);
    else giveLabEnergy(creep, state, lab);
    return;
  }
  deliverToSinks(creep, { storage: true, upgraders: true });
}

export function runHauler(creep: Creep): void {
  sweepCargoOrigins();
  count(creep.memory.home, "ht");
  // A supply note lives as long as the hauler holds its resource (it is set on the withdraw tick).
  const note = supplyNote(creep.name);
  if (note !== undefined && creep.store.getUsedCapacity(note.resource) <= 0) clearSupplyNote(creep.name);

  const cargo = nonEnergyCargo(creep);
  if (cargo !== undefined) {
    const state = stateOf(creep);
    if (!deliverSupply(creep, state, cargo)) deliverCargo(creep, state, cargo);
    return;
  }
  cargoOrigin.delete(creep.name);
  if (!updateWorking(creep)) {
    if (gather(creep)) return;
    if (!hasEnergy(creep)) {
      count(creep.memory.home, "hi");
      idle(creep);
      return;
    }
    creep.memory.working = true; // partial load and nothing left to grab: deliver what we have
  }
  if (deliverSupply(creep, stateOf(creep), RESOURCE_ENERGY)) return;
  deliver(creep);
}
