// Shared geometry for classifying built labs and planning new labs.

import { CONFIG } from "../config";
import { roomMatrix } from "../utils/movement";
import { isWall, type Placement, type PlacementCtx, tileKey, type XY } from "./layout";
import { type RoomState, storageEnergy } from "./roomState";

const INPUT_PAIR_RANGE = 4;
const REACTION_RANGE = 2;
const rangeXY = (a: XY, b: XY): number => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));

interface PairChoice {
  i: number;
  j: number;
  /** Other labs within REACTION_RANGE of both. */
  shared: number;
  dist: number;
}

/** Candidate input pairs (within INPUT_PAIR_RANGE), best first. Deterministic for a given order. */
function rankPairs(spots: readonly XY[]): PairChoice[] {
  const out: PairChoice[] = [];
  for (let i = 0; i < spots.length; i++) {
    const a = spots[i];
    if (a === undefined) continue;
    for (let j = i + 1; j < spots.length; j++) {
      const b = spots[j];
      if (b === undefined) continue;
      const dist = rangeXY(a, b);
      if (dist > INPUT_PAIR_RANGE) continue;
      let shared = 0;
      for (let k = 0; k < spots.length; k++) {
        const c = spots[k];
        if (k !== i && k !== j && c !== undefined && rangeXY(c, a) <= REACTION_RANGE && rangeXY(c, b) <= REACTION_RANGE) shared++;
      }
      out.push({ i, j, shared, dist });
    }
  }
  out.sort((p, q) => q.shared - p.shared || p.dist - q.dist || p.i - q.i || p.j - q.j);
  return out;
}

export interface LabLayout {
  key: string;
  inputs: [Id<StructureLab>, Id<StructureLab>] | undefined;
  reactions: Array<Id<StructureLab>>;
  /** Boost lab candidate (role only while a boost compound is stocked). */
  boost: Id<StructureLab> | undefined;
}

const layouts = new Map<string, LabLayout>();

export function layoutOf(state: RoomState): LabLayout {
  const labs = [...state.labs].sort((a, b) => tileKey(a.pos.x, a.pos.y) - tileKey(b.pos.x, b.pos.y));
  const anchor = state.spawns[0]?.pos ?? state.storage?.pos;
  const key = `${labs.map((l) => l.id).join(",")}|${anchor !== undefined ? tileKey(anchor.x, anchor.y) : -1}`;
  const cached = layouts.get(state.room.name);
  if (cached !== undefined && cached.key === key) return cached;

  let inputs: LabLayout["inputs"];
  const reactions: Array<Id<StructureLab>> = [];
  const best = rankPairs(labs.map((l) => ({ x: l.pos.x, y: l.pos.y })))[0];
  const a = best !== undefined ? labs[best.i] : undefined;
  const b = best !== undefined ? labs[best.j] : undefined;
  if (a !== undefined && b !== undefined) {
    inputs = [a.id, b.id];
    for (const l of labs) {
      if (l !== a && l !== b && l.pos.inRangeTo(a, REACTION_RANGE) && l.pos.inRangeTo(b, REACTION_RANGE)) reactions.push(l.id);
    }
  }

  let boost: Id<StructureLab> | undefined;
  let bestScore = Infinity;
  for (const l of labs) {
    if (l === a || l === b) continue;
    const score = (reactions.includes(l.id) ? 1000 : 0) + (anchor !== undefined ? l.pos.getRangeTo(anchor) : 0);
    if (score < bestScore) {
      boost = l.id;
      bestScore = score;
    }
  }

  const layout: LabLayout = { key, inputs, reactions, boost };
  layouts.set(state.room.name, layout);
  return layout;
}


const PAIR_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [1, 1],
  [1, -1],
  [2, 0],
  [0, 2],
];
/** A fresh cluster's input labs are searched within this range of the storage (else the spawn). */
const FRESH_SEARCH_RANGE = 8;
/** Keep fresh clusters out of the upgrade area; adopted old-bot pairs only off the controller itself. */
const FRESH_CONTROLLER_RANGE = 3;
const ADOPT_CONTROLLER_RANGE = 1;

function labTarget(rcl: number): number {
  return Math.min(CONFIG.labs.maxLabs, CONTROLLER_STRUCTURES[STRUCTURE_LAB][rcl] ?? 0);
}

/** Tiles labs must not take: harvest/upgrade spots, spawn exits (and storage access for fresh clusters). */
function blockedTiles(ctx: PlacementCtx, controllerRange: number, fresh: boolean): Set<number> {
  const blocked = new Set<number>();
  const around = (p: XY, r: number): void => {
    for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) blocked.add(tileKey(p.x + dx, p.y + dy));
  };
  const { state, plan } = ctx;
  for (const s of state.sources) around(s.pos, 1);
  if (state.mineral !== undefined) around(state.mineral.pos, 1);
  for (const c of state.sourceContainers.values()) around(c.pos, 1);
  for (const xy of plan.sourceContainers.values()) around(xy, 1);
  if (state.controllerContainer !== undefined) around(state.controllerContainer.pos, 1);
  if (plan.controllerContainer !== undefined) around(plan.controllerContainer, 1);
  if (state.controllerLink !== undefined) around(state.controllerLink.pos, 1);
  if (ctx.room.controller !== undefined) around(ctx.room.controller.pos, controllerRange);
  for (const s of state.spawns) around(s.pos, 1);
  if (fresh && state.storage !== undefined) around(state.storage.pos, 1);
  return blocked;
}

/** Walkable neighbours of `p` that nothing (built, planned, claimed or in `solid`) will occupy. */
function openSides(ctx: PlacementCtx, matrix: CostMatrix, p: XY, solid: ReadonlySet<number>): number {
  let n = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      const x = p.x + dx;
      const y = p.y + dy;
      if (x < 1 || x > 48 || y < 1 || y > 48 || isWall(ctx.terrain, x, y) || matrix.get(x, y) >= 255) continue;
      const k = tileKey(x, y);
      if (!solid.has(k) && !ctx.taken.has(k)) n++;
    }
  }
  return n;
}

/**
 * Up to `n` of `cands` (in order) such that every new lab keeps a free side to be served from and
 * no neighbouring lab loses its last one.
 */
function accessiblePicks(ctx: PlacementCtx, matrix: CostMatrix, cluster: readonly XY[], cands: readonly XY[], n: number): XY[] {
  const solid = new Set<number>(cluster.map((c) => tileKey(c.x, c.y)));
  const picks: XY[] = [];
  for (const c of cands) {
    if (picks.length >= n) break;
    const k = tileKey(c.x, c.y);
    if (solid.has(k)) continue;
    const neighbours = [...cluster, ...picks].filter((l) => rangeXY(l, c) <= 1 && openSides(ctx, matrix, l, solid) > 0);
    solid.add(k);
    const ok = openSides(ctx, matrix, c, solid) > 0 && neighbours.every((l) => openSides(ctx, matrix, l, solid) > 0);
    if (ok) picks.push(c);
    else solid.delete(k);
  }
  return picks;
}

/** Free tiles within REACTION_RANGE of both inputs, best first: `parity` tiles, closest to the pair. */
function reactionTiles(ctx: PlacementCtx, a: XY, b: XY, blocked: ReadonlySet<number>, parity: number): XY[] {
  const anchor = ctx.state.storage?.pos ?? ctx.spawn.pos;
  const cands: Array<XY & { score: number }> = [];
  for (let x = Math.max(a.x, b.x) - REACTION_RANGE; x <= Math.min(a.x, b.x) + REACTION_RANGE; x++) {
    for (let y = Math.max(a.y, b.y) - REACTION_RANGE; y <= Math.min(a.y, b.y) + REACTION_RANGE; y++) {
      if (!ctx.isFree(x, y) || blocked.has(tileKey(x, y))) continue;
      const xy = { x, y };
      const score = ((x + y) % 2 === parity ? 0 : 1000) + (rangeXY(xy, a) + rangeXY(xy, b)) * 10 + anchor.getRangeTo(x, y);
      cands.push({ x, y, score });
    }
  }
  cands.sort((p, q) => p.score - q.score || tileKey(p.x, p.y) - tileKey(q.x, q.y));
  return cands.map((c) => ({ x: c.x, y: c.y }));
}

function commit(ctx: PlacementCtx, picks: readonly XY[]): Placement[] {
  for (const xy of picks) ctx.claim(xy);
  return picks.map((xy) => ({ xy, type: STRUCTURE_LAB }));
}

/** A new compact cluster near storage: 2 input labs on the hub parity, then reaction labs. */
function freshCluster(ctx: PlacementCtx, matrix: CostMatrix, existing: readonly XY[], toPlace: number): Placement[] {
  const blocked = blockedTiles(ctx, FRESH_CONTROLLER_RANGE, true);
  const anchor = ctx.state.storage?.pos ?? ctx.spawn.pos;
  const parity = (ctx.spawn.pos.x + ctx.spawn.pos.y) % 2;
  // Room for the reaction labs of the final cluster, not just this RCL's.
  const wantReactions = Math.max(1, labTarget(8) - 2);
  const ok = (x: number, y: number): boolean => (x + y) % 2 === parity && ctx.isFree(x, y) && !blocked.has(tileKey(x, y));

  let best: { a: XY; b: XY; score: number } | undefined;
  for (let dx = -FRESH_SEARCH_RANGE; dx <= FRESH_SEARCH_RANGE; dx++) {
    for (let dy = -FRESH_SEARCH_RANGE; dy <= FRESH_SEARCH_RANGE; dy++) {
      const a = { x: anchor.x + dx, y: anchor.y + dy };
      if (!ok(a.x, a.y)) continue;
      for (const [ox, oy] of PAIR_OFFSETS) {
        const b = { x: a.x + ox, y: a.y + oy };
        if (!ok(b.x, b.y)) continue;
        let room = 0;
        for (let x = Math.max(a.x, b.x) - REACTION_RANGE; x <= Math.min(a.x, b.x) + REACTION_RANGE; x++) {
          for (let y = Math.max(a.y, b.y) - REACTION_RANGE; y <= Math.min(a.y, b.y) + REACTION_RANGE; y++) {
            if ((x !== a.x || y !== a.y) && (x !== b.x || y !== b.y) && ok(x, y)) room++;
          }
        }
        if (room === 0) continue;
        const score = (wantReactions - Math.min(room, wantReactions)) * 100 + rangeXY(a, anchor) + rangeXY(b, anchor);
        if (best === undefined || score < best.score) best = { a, b, score };
      }
    }
  }
  if (best === undefined) return [];

  const inputs = accessiblePicks(ctx, matrix, existing, [best.a, best.b], 2);
  if (inputs.length < 2) return [];
  const out = commit(ctx, inputs);
  if (toPlace > 2) {
    const tiles = reactionTiles(ctx, best.a, best.b, blocked, parity);
    out.push(...commit(ctx, accessiblePicks(ctx, matrix, [...existing, ...inputs], tiles, toPlace - 2)));
  }
  return out;
}

/** ConstructionManager provider: lab sites for the current RCL. Claim every returned tile. */
export function planLabSites(ctx: PlacementCtx): Placement[] {
  if (ctx.rcl < CONFIG.labs.fromRcl) return [];
  const { state } = ctx;
  // Plan sites once the terminal is online and there's a budget for building the cluster in stages.
  if (state.terminal === undefined || storageEnergy(state) < CONFIG.labs.buildMinStorage) return [];
  // Existing labs (old-bot ones included) and our lab sites all count.
  const existing: XY[] = state.labs.map((l) => ({ x: l.pos.x, y: l.pos.y }));
  for (const s of state.sites) if (s.structureType === STRUCTURE_LAB) existing.push({ x: s.pos.x, y: s.pos.y });
  existing.sort((p, q) => tileKey(p.x, p.y) - tileKey(q.x, q.y));
  const toPlace = labTarget(ctx.rcl) - existing.length;
  if (toPlace <= 0) return [];

  const matrix = roomMatrix(ctx.room);

  // Adopt existing labs within range 4 of each other as the input pair (best pair first): new labs
  // go on free tiles within range 2 of both.
  const blocked = blockedTiles(ctx, ADOPT_CONTROLLER_RANGE, false);
  const loneLab = existing.length === 1 ? existing[0] : undefined;
  if (loneLab !== undefined && toPlace >= 2) {
    const options = reactionTiles(ctx, loneLab, loneLab, blocked, (loneLab.x + loneLab.y) % 2);
    for (const input of options) {
      if (accessiblePicks(ctx, matrix, existing, [input], 1).length === 0) continue;
      const outputTiles = reactionTiles(ctx, loneLab, input, blocked, (input.x + input.y) % 2);
      const outputs = accessiblePicks(ctx, matrix, [loneLab, input], outputTiles, toPlace - 1);
      if (outputs.length > 0) return commit(ctx, [input, ...outputs]);
    }
    if (toPlace === 2) return [];
  }
  for (const pair of rankPairs(existing)) {
    const a = existing[pair.i];
    const b = existing[pair.j];
    if (a === undefined || b === undefined) continue;
    const parity = (a.x + a.y) % 2 === (b.x + b.y) % 2 ? (a.x + a.y) % 2 : (ctx.spawn.pos.x + ctx.spawn.pos.y) % 2;
    const picks = accessiblePicks(ctx, matrix, existing, reactionTiles(ctx, a, b, blocked, parity), toPlace);
    if (picks.length > 0) return commit(ctx, picks);
  }

  // No adoptable pair (or no room around one): a fresh cluster near storage.
  if (toPlace < 2) return [];
  return freshCluster(ctx, matrix, existing, toPlace);
}
