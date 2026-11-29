// Mineral harvester: mines the home room's mineral through the extractor and carries the haul to
// the terminal (else storage). Registered in roles/index.ts.
//
// State machine on creep.memory.working, based on the creep's TOTAL store (common.updateWorking
// is energy-only):
//   gathering (false) — walk next to the mineral and harvest; ERR_TIRED during the extractor
//                       cooldown is normal, so the call is simply skipped while it cools down.
//   delivering (true) — full (or the mineral ran dry / life is running out while carrying):
//                       transfer the mineral first, then anything else carried, one type per tick.
//   idle              — mineral depleted (or no extractor) and empty: park near storage.
// No Memory beyond role/home/working.

import { getRoomState, type RoomState } from "../kernel/roomState";
import { travelTo } from "../utils/movement";
import { goHome } from "./travel";

/** Ticks per tile a loaded miner may need on the way back (WORK-heavy, few MOVE), plus slack. */
const RETURN_TICKS_PER_TILE = 3;
const RETURN_SLACK = 20;

type Drop = StructureTerminal | StructureStorage;

/** Terminal if it has room, else storage. */
function dropTarget(state: RoomState): Drop | undefined {
  const t = state.terminal;
  if (t !== undefined && t.store.getFreeCapacity() > 0) return t;
  const s = state.storage;
  if (s !== undefined && s.store.getFreeCapacity() > 0) return s;
  return undefined;
}

/** The room's mineral first, then any other resource the creep carries. */
function carriedType(creep: Creep, preferred: MineralConstant | undefined): ResourceConstant | undefined {
  if (preferred !== undefined && creep.store.getUsedCapacity(preferred) > 0) return preferred;
  // Object.keys, not for..in: the Store prototype's methods are enumerable.
  for (const key of Object.keys(creep.store)) {
    const type = key as ResourceConstant;
    if (creep.store.getUsedCapacity(type) > 0) return type;
  }
  return undefined;
}

function park(creep: Creep, state: RoomState): void {
  const anchor = state.storage ?? state.spawns[0];
  if (anchor !== undefined) travelTo(creep, anchor, 3);
}

function deliver(creep: Creep, state: RoomState, mineral: Mineral | undefined): void {
  const target = dropTarget(state);
  if (target === undefined) {
    park(creep, state); // terminal and storage both full: hold the load and wait
    return;
  }
  if (!creep.pos.isNearTo(target)) {
    travelTo(creep, target, 1);
    return;
  }
  const type = carriedType(creep, mineral?.mineralType);
  if (type === undefined) return;
  const amount = Math.min(creep.store.getUsedCapacity(type), target.store.getFreeCapacity(type));
  if (amount > 0) creep.transfer(target, type, amount);
}

function mine(creep: Creep, mineral: Mineral, extractor: StructureExtractor): void {
  if (!creep.pos.isNearTo(mineral)) {
    travelTo(creep, mineral, 1);
    return;
  }
  if (extractor.cooldown > 0) return; // harvest() would return ERR_TIRED
  creep.harvest(mineral);
}

export function runMineralHarvester(creep: Creep): void {
  if (!goHome(creep)) return;
  const state = getRoomState(creep.room);
  const mineral = state.mineral;
  const extractor = state.extractor;
  const canMine = mineral !== undefined && extractor !== undefined && mineral.mineralAmount > 0;

  const used = creep.store.getUsedCapacity();
  const free = creep.store.getFreeCapacity();
  // "Full" = the next harvest would overflow (harvested minerals that don't fit are dropped).
  const perHarvest = creep.getActiveBodyparts(WORK) * HARVEST_MINERAL_POWER;

  // Bank the load before dying: minerals left in a tombstone are never collected.
  const drop = state.terminal ?? state.storage;
  const lead =
    mineral !== undefined && drop !== undefined ? mineral.pos.getRangeTo(drop) * RETURN_TICKS_PER_TILE + RETURN_SLACK : 0;
  const dying = creep.ticksToLive !== undefined && creep.ticksToLive <= lead;

  let working = creep.memory.working === true;
  if (working && used === 0) working = false;
  else if (!working && used > 0 && (free === 0 || free < perHarvest || !canMine || dying)) working = true;
  if (creep.memory.working !== working) creep.memory.working = working;

  if (working) {
    deliver(creep, state, mineral);
    return;
  }
  if (canMine && !dying) mine(creep, mineral, extractor);
  else park(creep, state);
}
