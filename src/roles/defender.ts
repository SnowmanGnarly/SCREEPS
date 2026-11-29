// Defender (Phase 7): rampart-covered melee / ranged defense of the home room. Never leaves it.
//
// Each tick:
//   1. Boost (never waited for): with more than CONFIG.labs.boostMinTicksToLive ticks to live,
//      walk to a lab LabManager.reserveCombatBoost offers *right now* for a part kind the creep
//      still has unboosted (attack / ranged / tough) and boost there — one visit per kind; after
//      BOOST_WALK_LIMIT ticks of walking (or an unreachable lab) it gives up for good.
//   2. Hostiles in the room (Source Keepers excluded):
//      a. post on a free walkable rampart (ours, nothing solid under it) within reach of a hostile
//         (1 melee / 3 ranged); posts are claimed per tick so two defenders never share one;
//      b. none in reach: if we out-power the hostiles, fight them in the open;
//      c. otherwise hold on the rampart nearest them (or stay on the current one);
//      d. no reachable rampart: hold out of reach near the spawn — towers and safe mode handle it.
//   3. Attack whatever is in reach (also while walking): healers first, then lowest effective HP
//      (boosted TOUGH counted); ranged uses rangedMassAttack when its summed damage is worth at
//      least MASS_MIN single shots (3 hostiles adjacent, or the same by range falloff).
//   4. Room clear: park next to storage (else near the spawn), off roads when possible.
//
// Larger-squad rule: when the hostiles' combat power (DefenseManager.combatPower: boost-aware
// ATTACK + RANGED_ATTACK + HEAL per tick, summed over all hostiles) is ≥ that of our defenders in
// the room, every off-rampart tile within 2 of a hostile with ATTACK, or within 4 of one with
// RANGED_ATTACK (one step plus its attack range), costs 255 in the defender's own cost matrix
// (roomMatrix + creeps + room edges, so it can't step out of the room either). A defender already
// caught inside that zone escapes with those tiles at a high but finite cost instead.
//
// Heap only (paths are searched per tick while hostiles move; nothing beyond role/home in Memory).

import { CONFIG } from "../config";
import { type CombatPicture, combatPicture, effectiveHits } from "../kernel/DefenseManager";
import { claimBoostAction, reserveCombatBoost } from "../kernel/LabManager";
import { tileKey, type XY } from "../kernel/layout";
import { getRoomState, type RoomState } from "../kernel/roomState";
import { roomMatrix, travelTo } from "../utils/movement";
import { count } from "../utils/telemetry";
import { onExit } from "./travel";

type BoostKind = "attack" | "ranged" | "tough";

const BOOST_PARTS: ReadonlyArray<readonly [BoostKind, BodyPartConstant]> = [
  ["attack", ATTACK],
  ["ranged", RANGED_ATTACK],
  ["tough", TOUGH],
];

/** A defender still not at its boost lab after this many ticks fights unboosted. */
const BOOST_WALK_LIMIT = 50;
/** Path cost of a tile one of our creeps stands on: avoided, but never a wall. */
const OWN_CREEP_COST = 10;
/** Cost of a danger tile for a defender already caught inside a larger squad's reach. */
const ESCAPE_COST = 40;
/** rangedMassAttack damage per part by range, relative to one rangedAttack. */
const MASS_RATE: Readonly<Record<number, number>> = { 0: 1, 1: 1, 2: 0.4, 3: 0.1 };
const MASS_MIN = 3;
/** Holding near the spawn: stay once within this range. */
const HOLD_RANGE = 3;

// ---------------------------------------------------------------------------
// Heap state
// ---------------------------------------------------------------------------

interface BoostTrip {
  since: number;
  done: Set<BoostKind>;
}

/** Defender name → its boost trip, or null once given up. */
const boostTrips = new Map<string, BoostTrip | null>();

interface TileCache {
  structures: number;
  sites: number;
  tiles: XY[];
  keys: Set<number>;
}

/** Walkable rampart tiles per room. */
const rampartCache = new Map<string, TileCache>();
/** Parking tiles per room, best first. */
const parkCache = new Map<string, TileCache>();

/** Per room, per tick: the fight, creep positions, post claims and lazily built matrices. */
interface Nav {
  tick: number;
  picture: CombatPicture;
  ramparts: TileCache;
  /** Tile → id of the creep standing there at the start of the tick. */
  creepAt: Map<number, string>;
  /** Posts / parking tiles taken by defenders this tick. */
  claimed: Set<number>;
  /** 1 = off-rampart tile within reach of a larger squad (only while one is here). */
  danger: Uint8Array | undefined;
  calm?: CostMatrix;
  hard?: CostMatrix;
  soft?: CostMatrix;
}

const navs = new Map<string, Nav>();
let lastSweep = 0;

function sweep(): void {
  if (Game.time - lastSweep < 100) return;
  lastSweep = Game.time;
  for (const name of boostTrips.keys()) if (!(name in Game.creeps)) boostTrips.delete(name);
  for (const [room, nav] of navs) if (nav.tick !== Game.time) navs.delete(room);
  for (const room of rampartCache.keys()) if (!(room in Game.rooms)) rampartCache.delete(room);
  for (const room of parkCache.keys()) if (!(room in Game.rooms)) parkCache.delete(room);
}

function fresh(cached: TileCache | undefined, state: RoomState): cached is TileCache {
  return cached !== undefined && cached.structures === state.structureCount && cached.sites === state.sites.length;
}

function toCache(state: RoomState, tiles: XY[]): TileCache {
  const keys = new Set<number>();
  for (const t of tiles) keys.add(tileKey(t.x, t.y));
  return { structures: state.structureCount, sites: state.sites.length, tiles, keys };
}

/** Our ramparts we can stand on (no spawn, tower, storage… under them). */
function walkableRamparts(state: RoomState): TileCache {
  const cached = rampartCache.get(state.room.name);
  if (fresh(cached, state)) return cached;
  const matrix = roomMatrix(state.room);
  const tiles: XY[] = [];
  for (const r of state.ramparts) if (matrix.get(r.pos.x, r.pos.y) < 255) tiles.push({ x: r.pos.x, y: r.pos.y });
  const entry = toCache(state, tiles);
  rampartCache.set(state.room.name, entry);
  return entry;
}

/**
 * Parking tiles when the room is clear: 3–6 from storage (else the spawn), never next to a
 * structure (keeps hub walkways, storage and extension access free for haulers), off roads first.
 * Falls back to any open tile 3–6 away if the base is packed.
 */
function parkSpots(state: RoomState): readonly XY[] {
  const cached = parkCache.get(state.room.name);
  if (fresh(cached, state)) return cached.tiles;
  const anchor = state.storage?.pos ?? state.spawns[0]?.pos;
  const scored: Array<XY & { score: number }> = [];
  if (anchor !== undefined) {
    const matrix = roomMatrix(state.room);
    const terrain = state.room.getTerrain();
    const isWallAt = (x: number, y: number): boolean => (terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0;
    const nextToStructure = (x: number, y: number): boolean => {
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          if ((dx !== 0 || dy !== 0) && !isWallAt(x + dx, y + dy) && matrix.get(x + dx, y + dy) >= 255) return true;
        }
      }
      return false;
    };
    for (let dx = -6; dx <= 6; dx++) {
      for (let dy = -6; dy <= 6; dy++) {
        const r = Math.max(Math.abs(dx), Math.abs(dy));
        const x = anchor.x + dx;
        const y = anchor.y + dy;
        if (r < 3 || x < 2 || x > 47 || y < 2 || y > 47) continue;
        if (isWallAt(x, y) || matrix.get(x, y) >= 255) continue;
        const road = matrix.get(x, y) === 1; // roomMatrix: roads cost 1
        scored.push({ x, y, score: (nextToStructure(x, y) ? 100 : 0) + (road ? 20 : 0) + r + (dx * dx + dy * dy) / 1000 });
      }
    }
  }
  scored.sort((a, b) => a.score - b.score);
  const entry = toCache(
    state,
    scored.map((t) => ({ x: t.x, y: t.y })),
  );
  parkCache.set(state.room.name, entry);
  return entry.tiles;
}

/** Tiles a hostile can hit next tick: one step plus its attack range. */
function reachOf(h: Creep): number {
  return h.getActiveBodyparts(RANGED_ATTACK) > 0 ? 4 : 2;
}

function dangerTiles(picture: CombatPicture, safe: ReadonlySet<number>): Uint8Array | undefined {
  if (!picture.larger) return undefined;
  const danger = new Uint8Array(2500);
  for (const h of picture.armed) {
    const r = reachOf(h);
    for (let x = Math.max(0, h.pos.x - r); x <= Math.min(49, h.pos.x + r); x++) {
      for (let y = Math.max(0, h.pos.y - r); y <= Math.min(49, h.pos.y + r); y++) {
        const k = tileKey(x, y);
        if (!safe.has(k)) danger[k] = 1;
      }
    }
  }
  return danger;
}

function navFor(state: RoomState): Nav {
  const room = state.room;
  const cached = navs.get(room.name);
  if (cached !== undefined && cached.tick === Game.time) return cached;
  const picture = combatPicture(state);
  const ramparts = walkableRamparts(state);
  const creepAt = new Map<number, string>();
  for (const c of room.find(FIND_CREEPS)) creepAt.set(tileKey(c.pos.x, c.pos.y), c.id);
  for (const c of room.find(FIND_POWER_CREEPS)) creepAt.set(tileKey(c.pos.x, c.pos.y), c.id);
  const nav: Nav = {
    tick: Game.time,
    picture,
    ramparts,
    creepAt,
    claimed: new Set(),
    danger: dangerTiles(picture, ramparts.keys),
  };
  navs.set(room.name, nav);
  return nav;
}

// ---------------------------------------------------------------------------
// Movement (own PathFinder searches: maxRooms 1, edges blocked)
// ---------------------------------------------------------------------------

/** roomMatrix + room edges + creeps (hostile: impassable, ours: avoided). */
function calmMatrix(nav: Nav, room: Room): CostMatrix {
  if (nav.calm !== undefined) return nav.calm;
  const m = roomMatrix(room).clone();
  for (let i = 0; i < 50; i++) {
    m.set(i, 0, 255);
    m.set(i, 49, 255);
    m.set(0, i, 255);
    m.set(49, i, 255);
  }
  const mark = (pos: RoomPosition, my: boolean): void => {
    if (!my) m.set(pos.x, pos.y, 255);
    else if (m.get(pos.x, pos.y) < OWN_CREEP_COST) m.set(pos.x, pos.y, OWN_CREEP_COST);
  };
  for (const c of room.find(FIND_CREEPS)) mark(c.pos, c.my);
  for (const c of room.find(FIND_POWER_CREEPS)) mark(c.pos, c.my);
  nav.calm = m;
  return m;
}

/** calm + the larger squad's reach: impassable, or (escaping from inside it) just expensive. */
function combatMatrix(nav: Nav, room: Room, escaping: boolean): CostMatrix {
  const calm = calmMatrix(nav, room);
  const danger = nav.danger;
  if (danger === undefined) return calm;
  const cached = escaping ? nav.soft : nav.hard;
  if (cached !== undefined) return cached;
  const m = calm.clone();
  for (let k = 0; k < 2500; k++) {
    if (danger[k] !== 1) continue;
    const x = Math.floor(k / 50);
    const y = k % 50;
    const cost = m.get(x, y);
    if (cost < 255) m.set(x, y, escaping ? Math.max(cost, ESCAPE_COST) : 255);
  }
  if (escaping) nav.soft = m;
  else nav.hard = m;
  return m;
}

function inDanger(creep: Creep, nav: Nav): boolean {
  return nav.danger !== undefined && nav.danger[tileKey(creep.pos.x, creep.pos.y)] === 1;
}

interface Goal {
  pos: RoomPosition;
  range: number;
}

function search(creep: Creep, nav: Nav, goals: readonly Goal[], flee = false): PathFinderPath {
  const room = creep.room;
  const matrix = combatMatrix(nav, room, inDanger(creep, nav));
  return PathFinder.search(creep.pos, [...goals], {
    plainCost: 2,
    swampCost: 10,
    maxRooms: 1,
    maxOps: CONFIG.movement.maxOps,
    flee,
    roomCallback: (name) => (name === room.name ? matrix : false),
  });
}

function stepAlong(creep: Creep, res: PathFinderPath): void {
  const next = res.path[0];
  if (next !== undefined) creep.move(creep.pos.getDirectionTo(next));
}

/**
 * Step toward the nearest reachable tile of `tiles`; claims it when the path is complete. False
 * when none is reachable (a partial path is still walked when `partialOk`).
 */
function goTo(creep: Creep, nav: Nav, tiles: readonly XY[], partialOk: boolean): boolean {
  if (tiles.length === 0) return false;
  const goals = tiles.map((t) => ({ pos: new RoomPosition(t.x, t.y, creep.room.name), range: 0 }));
  const res = search(creep, nav, goals);
  if (res.incomplete && !partialOk) return false;
  const end = res.path[res.path.length - 1];
  if (end === undefined) return !res.incomplete;
  if (!res.incomplete) nav.claimed.add(tileKey(end.x, end.y));
  stepAlong(creep, res);
  return true;
}

function occupiedByOther(nav: Nav, k: number, creep: Creep): boolean {
  const id = nav.creepAt.get(k);
  return id !== undefined && id !== creep.id;
}

// ---------------------------------------------------------------------------
// Boosting
// ---------------------------------------------------------------------------

function unboosted(creep: Creep, type: BodyPartConstant): number {
  let n = 0;
  for (const p of creep.body) if (p.type === type && p.boost === undefined) n++;
  return n;
}

/** True while this tick is spent walking to a boost lab. */
function seekBoost(creep: Creep, state: RoomState, nav: Nav): boolean {
  const ttl = creep.ticksToLive;
  if (ttl === undefined || ttl <= CONFIG.labs.boostMinTicksToLive) {
    boostTrips.delete(creep.name);
    return false;
  }
  let trip = boostTrips.get(creep.name);
  if (trip === null) return false;

  let walkTo: StructureLab | undefined;
  let best = Infinity;
  let waitAtLab = false;
  for (const [kind, part] of BOOST_PARTS) {
    if (trip?.done.has(kind) === true) continue;
    const n = unboosted(creep, part);
    if (n === 0) continue;
    const offer = reserveCombatBoost(state, kind, n);
    if (offer === undefined) continue; // nothing stocked right now: never wait for it
    if (trip === undefined) {
      trip = { since: Game.time, done: new Set() };
      boostTrips.set(creep.name, trip);
    }
    if (creep.pos.isNearTo(offer.lab)) {
      // The engine keeps one boostCreep intent per lab per tick: if another creep has this lab's
      // intent, stay next to it one more tick (the walk limit still bounds the trip).
      if (!claimBoostAction(offer.lab)) {
        waitAtLab = true;
        continue;
      }
      // The lab acts, not the creep: it still moves / attacks this tick. One visit per kind; a
      // refused intent (rc ≠ OK) also ends that kind so it never loops.
      if (offer.lab.boostCreep(creep, offer.parts) === OK) count(creep.memory.home, "bp", offer.parts);
      trip.done.add(kind);
      continue;
    }
    const r = creep.pos.getRangeTo(offer.lab);
    if (r < best) {
      best = r;
      walkTo = offer.lab;
    }
  }
  if (walkTo === undefined && waitAtLab && trip !== undefined && Game.time - trip.since <= BOOST_WALK_LIMIT) return true;
  if (walkTo === undefined || trip === undefined) return false;
  if (Game.time - trip.since > BOOST_WALK_LIMIT) {
    boostTrips.set(creep.name, null);
    return false;
  }
  const res = search(creep, nav, [{ pos: walkTo.pos, range: 1 }]);
  if (res.incomplete || res.path.length === 0) {
    boostTrips.set(creep.name, null); // unreachable (or behind the enemy): fight unboosted
    return false;
  }
  stepAlong(creep, res);
  return true;
}

// ---------------------------------------------------------------------------
// Combat
// ---------------------------------------------------------------------------

function isMelee(creep: Creep): boolean {
  return !creep.body.some((p) => p.type === RANGED_ATTACK);
}

function nearestRange(t: XY, hostiles: readonly Creep[]): number {
  let d = Infinity;
  for (const h of hostiles) d = Math.min(d, Math.max(Math.abs(h.pos.x - t.x), Math.abs(h.pos.y - t.y)));
  return d;
}

/** Healers first, then the lowest effective HP. */
function victim(list: readonly Creep[]): Creep | undefined {
  let best: Creep | undefined;
  let bestHealer = false;
  let bestHp = Infinity;
  for (const c of list) {
    const healer = c.getActiveBodyparts(HEAL) > 0;
    const hp = effectiveHits(c);
    if (best === undefined || (healer && !bestHealer) || (healer === bestHealer && hp < bestHp)) {
      best = c;
      bestHealer = healer;
      bestHp = hp;
    }
  }
  return best;
}

function attackInReach(creep: Creep, picture: CombatPicture, melee: boolean): void {
  const inRange = picture.targets.filter((h) => creep.pos.inRangeTo(h, melee ? 1 : 3));
  const target = victim(inRange);
  if (target === undefined) return;
  if (melee) {
    creep.attack(target);
    return;
  }
  let mass = 0;
  for (const h of inRange) mass += MASS_RATE[creep.pos.getRangeTo(h)] ?? 0;
  if (mass >= MASS_MIN) creep.rangedMassAttack();
  else creep.rangedAttack(target);
}

/** Out-powering them: walk into reach of the nearest reachable hostile. */
function engage(creep: Creep, nav: Nav, reach: number): boolean {
  const targets = nav.picture.targets;
  if (targets.length === 0) return false;
  if (targets.some((h) => creep.pos.inRangeTo(h, reach))) return true;
  const res = search(
    creep,
    nav,
    targets.map((h) => ({ pos: h.pos, range: reach })),
  );
  if (res.incomplete || res.path.length === 0) return false;
  stepAlong(creep, res);
  return true;
}

/** Out of the larger squad's reach (flee search; danger tiles cost ESCAPE_COST). */
function flee(creep: Creep, nav: Nav): void {
  const goals = nav.picture.armed.map((h) => ({ pos: h.pos, range: reachOf(h) + 1 }));
  if (goals.length > 0) stepAlong(creep, search(creep, nav, goals, true));
}

function holdNearSpawn(creep: Creep, state: RoomState, nav: Nav): void {
  if (inDanger(creep, nav)) {
    flee(creep, nav);
    return;
  }
  const anchor = state.spawns[0] ?? state.storage;
  if (anchor === undefined || creep.pos.inRangeTo(anchor, HOLD_RANGE)) return;
  stepAlong(creep, search(creep, nav, [{ pos: anchor.pos, range: HOLD_RANGE - 1 }])); // partial is fine
}

function fight(creep: Creep, state: RoomState, nav: Nav, melee: boolean): void {
  const reach = melee ? 1 : 3;
  const { picture } = nav;
  const here = tileKey(creep.pos.x, creep.pos.y);
  const onRampart = nav.ramparts.keys.has(here);
  const free = (k: number): boolean => k === here || (!nav.claimed.has(k) && !occupiedByOther(nav, k, creep));

  const inReach: XY[] = [];
  const holding: Array<{ xy: XY; d: number }> = [];
  let hereInReach = false;
  let minD = Infinity;
  for (const t of nav.ramparts.tiles) {
    const k = tileKey(t.x, t.y);
    if (!free(k)) continue;
    const d = nearestRange(t, picture.targets);
    if (d <= reach) {
      inReach.push(t);
      if (k === here) hereInReach = true;
    } else {
      holding.push({ xy: t, d });
      minD = Math.min(minD, d);
    }
  }

  // a. A rampart within reach: stay on ours, or walk to the nearest reachable free one.
  if (hereInReach) {
    nav.claimed.add(here);
    return;
  }
  if (goTo(creep, nav, inReach, false)) return;

  // b. None in reach and we out-power them: fight in the open.
  if (!picture.larger && engage(creep, nav, reach)) return;

  // c. Hold on the rampart nearest the hostiles (or keep the one we're on).
  const near = holding.filter((h) => h.d <= minD + 1);
  if (onRampart && near.some((h) => tileKey(h.xy.x, h.xy.y) === here)) {
    nav.claimed.add(here);
    return;
  }
  if (goTo(
    creep,
    nav,
    near.map((h) => h.xy),
    false,
  )) {
    return;
  }
  if (onRampart) {
    nav.claimed.add(here);
    return;
  }

  // d. No reachable rampart: out of reach near the spawn.
  holdNearSpawn(creep, state, nav);
}

function park(creep: Creep, state: RoomState, nav: Nav): void {
  const here = tileKey(creep.pos.x, creep.pos.y);
  for (const t of parkSpots(state)) {
    const k = tileKey(t.x, t.y);
    if (k === here) {
      nav.claimed.add(k);
      return;
    }
    if (nav.claimed.has(k) || occupiedByOther(nav, k, creep)) continue;
    if (goTo(creep, nav, [t], true)) {
      nav.claimed.add(k);
      return;
    }
  }
}

export function runDefender(creep: Creep): void {
  if (creep.spawning) return;
  sweep();
  const home = creep.memory.home;
  if (creep.room.name !== home) {
    // Pushed (or spawned) outside: straight back; defenders never work another room.
    travelTo(creep, new RoomPosition(25, 25, home), 20);
    return;
  }
  const state = getRoomState(creep.room);
  const nav = navFor(state);
  const melee = isMelee(creep);
  if (onExit(creep.pos)) {
    // Just back in on an exit tile: step in first (idle there, the engine moves it back out).
    travelTo(creep, new RoomPosition(25, 25, home), 20);
  } else if (!seekBoost(creep, state, nav)) {
    if (nav.picture.targets.length === 0) park(creep, state, nav);
    else fight(creep, state, nav, melee);
  }
  attackInReach(creep, nav.picture, melee);
}
