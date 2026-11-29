// Automatic construction, as an ordered list of placement providers sharing one PlacementCtx:
//
//   containers → storage + towers → links (LinkManager) → extractor + terminal (TerminalManager)
//   → labs (LabManager) → observer (IntelManager) → factory + power spawn (EndgameManager)
//   → extensions → roads → ramparts → exit fortifications (FortifyPlanner)
//
// Runs on RCL change, on the first tick of a fresh global, and every CONFIG.construction.intervalTicks.
// Each provider is isolated by try/catch. Providers claim the tiles they return, so later
// providers never pick the same tile; this runner creates the sites and spends the shared budget.
// Hub structures share one checkerboard of slots around the spawn (see layout.ts); until RCL 4
// the nearest free slot is held for the storage. Nothing positional ever goes into Memory.
//
// Roads (RCL CONFIG.roads.fromRcl+): RoadPlanner keeps a heap-cached route plan from the anchor
// (storage, else spawn) to sources, controller and mineral; at most CONFIG.roads.maxActiveSites
// road sites are open at once, nearest the anchor first, on tiles that hold nothing yet (roads
// from an older bot are reused, never duplicated).
// Ramparts (RCL CONFIG.ramparts.fromRcl+): one on each spawn, storage, terminal and tower tile
// without a rampart or rampart site; towers (DefenseManager) keep them repaired.
// Exit fortifications (RCL CONFIG.defense.fortifyFromRcl+) go last so the exit line never takes a
// core tile: walls on the line, rampart gates where our creeps walk (FortifyPlanner).

import { CONFIG } from "../config";
import { logError, logInfo } from "../utils/logger";
import { forgetPlan, type Placement, PlacementCtx, tileKey } from "./layout";
import { planEndgameSites } from "./EndgameManager";
import { planExitFortifications } from "./FortifyPlanner";
import { planObserverSite } from "./IntelManager";
import { planLabSites } from "./LabManager";
import { planLinkSites } from "./LinkManager";
import { isCoreRoadTile, roadPlan } from "./RoadPlanner";
import { getRoomState, reserveOk, type RoomState } from "./roomState";
import { planMineralSites } from "./TerminalManager";

type Provider = (ctx: PlacementCtx) => Placement[];

const lastRun = new Map<string, { tick: number; rcl: number }>();

function hasContainerNear(state: RoomState, pos: RoomPosition, range: number): boolean {
  return state.sites.some((s) => s.structureType === STRUCTURE_CONTAINER && s.pos.inRangeTo(pos, range));
}

/** Source containers (RCL 1+) and the controller container (RCL 2+). */
function planContainers(ctx: PlacementCtx): Placement[] {
  const { state, plan, room } = ctx;
  const cfg = CONFIG.construction;
  const out: Placement[] = [];
  let containers = state.containers.length + state.sites.filter((s) => s.structureType === STRUCTURE_CONTAINER).length;
  const cap = CONTROLLER_STRUCTURES[STRUCTURE_CONTAINER][state.rcl] ?? 0;

  if (state.rcl >= cfg.sourceContainersAtRcl) {
    for (const source of state.sources) {
      if (containers >= cap) break;
      if (state.sourceContainers.has(source.id) || hasContainerNear(state, source.pos, 1)) continue;
      const xy = plan.sourceContainers.get(source.id);
      if (xy === undefined) continue;
      out.push({ xy, type: STRUCTURE_CONTAINER });
      ctx.claim(xy);
      containers++;
    }
  }

  const ctl = room.controller;
  if (
    ctl !== undefined &&
    state.rcl >= cfg.controllerContainerAtRcl &&
    containers < cap &&
    state.controllerContainer === undefined &&
    !hasContainerNear(state, ctl.pos, 3) &&
    plan.controllerContainer !== undefined
  ) {
    out.push({ xy: plan.controllerContainer, type: STRUCTURE_CONTAINER });
    ctx.claim(plan.controllerContainer);
  }
  return out;
}

/** Storage (RCL 4) and towers on the nearest hub slots; before RCL 4 hold one slot for the storage. */
function planStorageAndTowers(ctx: PlacementCtx): Placement[] {
  const { state } = ctx;
  const storageNeed = ctx.missing(STRUCTURE_STORAGE);
  const towerNeed = ctx.missing(STRUCTURE_TOWER);
  const storagePlanned = state.storage !== undefined || state.sites.some((s) => s.structureType === STRUCTURE_STORAGE);
  const reserve = CONFIG.construction.reserveStorageSlot && storageNeed === 0 && !storagePlanned && state.rcl < 4 ? 1 : 0;

  const slots = ctx.freeHubSlots(reserve + storageNeed + towerNeed);
  const out: Placement[] = [];
  let i = 0;
  if (reserve > 0) {
    const held = slots[i++];
    if (held !== undefined) ctx.claim(held); // claimed, never placed: extensions skip it
  }
  const take = (type: BuildableStructureConstant, n: number): void => {
    for (let k = 0; k < n && i < slots.length; k++) {
      const xy = slots[i++];
      if (xy === undefined) continue;
      out.push({ xy, type });
      ctx.claim(xy);
    }
  };
  take(STRUCTURE_STORAGE, storageNeed);
  take(STRUCTURE_TOWER, towerNeed);
  return out;
}

/** Extensions on the next free hub slots (after storage/towers/links/terminal claimed theirs). */
function planExtensions(ctx: PlacementCtx): Placement[] {
  const out: Placement[] = [];
  for (const xy of ctx.freeHubSlots(ctx.missing(STRUCTURE_EXTENSION))) {
    out.push({ xy, type: STRUCTURE_EXTENSION });
    ctx.claim(xy);
  }
  return out;
}

/** Roads along the cached route plan, nearest the anchor first, throttled to a few open sites. */
function planRoads(ctx: PlacementCtx): Placement[] {
  const cfg = CONFIG.roads;
  if (ctx.rcl < cfg.fromRcl) return [];
  // Below the reserve floor only core roads (sources, controller) get sites: they cost 300 each and
  // double a road hauler's speed, which is how an empty storage fills up again. The rest waits.
  const coreOnly = !reserveOk(ctx.state);
  const open = ctx.state.sites.filter((s) => s.structureType === STRUCTURE_ROAD).length;
  const allowed = Math.min(cfg.maxActiveSites - open, ctx.budget);
  if (allowed <= 0) return [];

  const out: Placement[] = [];
  for (const xy of roadPlan(ctx)) {
    if (out.length >= allowed) break;
    if (xy.x <= 0 || xy.x >= 49 || xy.y <= 0 || xy.y >= 49) continue;
    const k = tileKey(xy.x, xy.y);
    if (ctx.occupied.has(k) || ctx.taken.has(k)) continue; // existing road, structure or site
    if (coreOnly && !isCoreRoadTile(ctx.room.name, xy.x, xy.y)) continue;
    out.push({ xy, type: STRUCTURE_ROAD });
    ctx.claim(xy);
  }
  return out;
}

/** Ramparts on top of spawns, then storage, terminal and towers (tiles without one or a site). */
function planRamparts(ctx: PlacementCtx): Placement[] {
  if (ctx.rcl < CONFIG.ramparts.fromRcl) return [];
  const { state } = ctx;
  const covered = new Set<number>();
  for (const r of state.ramparts) covered.add(tileKey(r.pos.x, r.pos.y));
  for (const s of state.sites) if (s.structureType === STRUCTURE_RAMPART) covered.add(tileKey(s.pos.x, s.pos.y));

  const keys: Structure[] = [...state.spawns];
  if (state.storage !== undefined && state.storage.my) keys.push(state.storage);
  if (state.terminal !== undefined) keys.push(state.terminal);
  keys.push(...state.towers);

  const out: Placement[] = [];
  for (const s of keys) {
    if (out.length >= ctx.budget) break;
    const k = tileKey(s.pos.x, s.pos.y);
    if (covered.has(k) || ctx.taken.has(k)) continue;
    covered.add(k);
    const xy = { x: s.pos.x, y: s.pos.y };
    out.push({ xy, type: STRUCTURE_RAMPART });
    ctx.claim(xy);
  }
  return out;
}

/** Provider order is part of the contract: earlier providers get the better tiles. */
const PROVIDERS: ReadonlyArray<[string, Provider]> = [
  ["containers", planContainers],
  ["storage+towers", planStorageAndTowers],
  ["links", planLinkSites],
  ["minerals", planMineralSites],
  ["labs", planLabSites],
  ["observer", planObserverSite],
  ["endgame", planEndgameSites],
  ["extensions", planExtensions],
  ["roads", planRoads],
  ["ramparts", planRamparts],
  ["fortify", planExitFortifications],
];

export function runConstruction(room: Room): void {
  const state = getRoomState(room);
  const spawn = state.spawns[0];
  if (spawn === undefined || state.rcl === 0) return;

  const last = lastRun.get(room.name);
  const due = last === undefined || last.rcl !== state.rcl || Game.time - last.tick >= CONFIG.construction.intervalTicks;
  if (!due) return;
  lastRun.set(room.name, { tick: Game.time, rcl: state.rcl });

  const budget = Math.min(
    CONFIG.construction.maxSitesPerRoom - state.sites.length,
    MAX_CONSTRUCTION_SITES - Object.keys(Game.constructionSites).length,
  );
  if (budget <= 0) return;

  const ctx = new PlacementCtx(room, state, spawn, budget);
  const placed: string[] = [];
  let full = false;

  for (const [name, provider] of PROVIDERS) {
    if (full || ctx.budget <= 0) break;
    try {
      for (const p of provider(ctx)) {
        if (ctx.budget <= 0) break;
        const rc = room.createConstructionSite(p.xy.x, p.xy.y, p.type);
        if (rc === OK) {
          placed.push(`${p.type}@${p.xy.x},${p.xy.y}`);
          ctx.budget--;
          ctx.claim(p.xy);
        } else if (rc === ERR_FULL) {
          full = true;
          break;
        }
        // ERR_RCL_NOT_ENOUGH / ERR_INVALID_TARGET: skip this one; the next run re-plans.
      }
    } catch (err) {
      logError(`construction ${name} ${room.name}`, err);
    }
  }

  if (placed.length > 0) {
    logInfo(`${room.name} RCL${state.rcl}: placed ${placed.length} site(s): ${placed.join(" ")}`);
    forgetPlan(room.name); // re-plan next run against the new sites
  }
}
