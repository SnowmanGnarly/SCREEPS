// Minimal Screeps engine mock for node:test.
//
// Each World runs in a fresh VM so heap caches never leak between tests.
// The suite exercises both the single-file and multi-module deployment formats.
//
// Only what the bot reads is modelled. Intents (spawnCreep, creep actions, construction sites) are
// recorded on the world instead of being resolved.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { deploymentModules, screepsModuleName } from "../scripts/screeps-modules.mjs";

const BUNDLE = fileURLToPath(new URL("./.bundle/bot.cjs", import.meta.url));

const DIST = new URL("../dist/", import.meta.url);
const modular = process.env.SCREEPS_TEST_BUILD === "modular";
const scripts = modular ? deploymentModules(DIST) : undefined;
const testEntry = modular
  ? ts.transpileModule(readFileSync(new URL("entry.mjs", import.meta.url), "utf8"), {
      fileName: "entry.js",
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
    }).outputText
  : undefined;

function execute(ctx, script, filename, load) {
  const module = { exports: {} };
  const run = vm.runInContext(`(function (require, module, exports) {\n${script}\n})`, ctx, { filename });
  run(load, module, module.exports);
  return module.exports;
}

function loadBot(ctx, production) {
  if (!modular) {
    const path = production ? new URL("main.js", DIST) : BUNDLE;
    return execute(ctx, readFileSync(path, "utf8"), String(path));
  }

  // The game caches the completed native module and throws on circular native loads.
  // The generated loader handles cycles among the TypeScript initializers.
  const initializing = Symbol("initializing");
  const cache = new Map();
  function requireModule(name) {
    if (cache.get(name) === initializing) throw new Error("Circular native module reference to " + name);
    if (cache.has(name)) return cache.get(name);
    const script = scripts[name];
    if (script === undefined) throw new Error("Unknown native Screeps module " + name);
    cache.set(name, initializing);
    try {
      const exports = execute(ctx, script, name + ".js", requireModule);
      cache.set(name, exports);
      return exports;
    } catch (err) {
      cache.delete(name);
      throw err;
    }
  }
  const main = requireModule("main");
  if (production) return main;
  const { load } = requireModule("module_loader");
  const loadTestExport = (path) => {
    const match = /^\.\.\/src\/(.+)\.ts$/.exec(path);
    if (match === null) throw new Error("Unrecognized test import " + path);
    return load(screepsModuleName(match[1]));
  };
  return execute(ctx, testEntry, "test/entry.mjs", loadTestExport);
}

// ---------------------------------------------------------------------------
// Engine constants (the subset src/ uses, values from the engine)
// ---------------------------------------------------------------------------

const BODY = { MOVE: "move", WORK: "work", CARRY: "carry", ATTACK: "attack", RANGED_ATTACK: "ranged_attack", TOUGH: "tough", HEAL: "heal", CLAIM: "claim" };
const RCL = (values) => Object.fromEntries(values.map((v, i) => [i, v]));

export const CONSTANTS = {
  OK: 0, ERR_NOT_OWNER: -1, ERR_NO_PATH: -2, ERR_NAME_EXISTS: -3, ERR_BUSY: -4, ERR_NOT_FOUND: -5,
  ERR_NOT_ENOUGH_ENERGY: -6, ERR_NOT_ENOUGH_RESOURCES: -6, ERR_INVALID_TARGET: -7, ERR_FULL: -8,
  ERR_NOT_IN_RANGE: -9, ERR_INVALID_ARGS: -10, ERR_TIRED: -11, ERR_NO_BODYPART: -12,
  ERR_RCL_NOT_ENOUGH: -14, ERR_GCL_NOT_ENOUGH: -15,

  FIND_CREEPS: 101, FIND_MY_CREEPS: 102, FIND_HOSTILE_CREEPS: 103, FIND_SOURCES_ACTIVE: 104, FIND_SOURCES: 105,
  FIND_DROPPED_RESOURCES: 106, FIND_STRUCTURES: 107, FIND_MY_STRUCTURES: 108, FIND_HOSTILE_STRUCTURES: 109,
  FIND_FLAGS: 110, FIND_CONSTRUCTION_SITES: 111, FIND_MY_SPAWNS: 112, FIND_HOSTILE_SPAWNS: 113,
  FIND_MY_CONSTRUCTION_SITES: 114, FIND_HOSTILE_CONSTRUCTION_SITES: 115, FIND_MINERALS: 116, FIND_NUKES: 117,
  FIND_TOMBSTONES: 118, FIND_POWER_CREEPS: 119, FIND_MY_POWER_CREEPS: 120, FIND_HOSTILE_POWER_CREEPS: 121,
  FIND_DEPOSITS: 122, FIND_RUINS: 123,

  TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
  LOOK_CREEPS: "creep", LOOK_STRUCTURES: "structure", LOOK_CONSTRUCTION_SITES: "constructionSite",
  TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,

  EVENT_ATTACK: 1, EVENT_OBJECT_DESTROYED: 2, EVENT_ATTACK_CONTROLLER: 3, EVENT_BUILD: 4, EVENT_HARVEST: 5,
  EVENT_HEAL: 6, EVENT_REPAIR: 7, EVENT_RESERVE_CONTROLLER: 8, EVENT_UPGRADE_CONTROLLER: 9, EVENT_EXIT: 10,
  EVENT_POWER: 11, EVENT_TRANSFER: 12,

  ...BODY,
  BODYPART_COST: { move: 50, work: 100, attack: 80, carry: 50, heal: 250, ranged_attack: 150, tough: 10, claim: 600 },
  ATTACK_POWER: 30, RANGED_ATTACK_POWER: 10, HEAL_POWER: 12, RANGED_HEAL_POWER: 4, HARVEST_POWER: 2,
  HARVEST_MINERAL_POWER: 1, UPGRADE_CONTROLLER_POWER: 1, CARRY_CAPACITY: 50,
  CREEP_LIFE_TIME: 1500, CREEP_SPAWN_TIME: 3, ENERGY_REGEN_TIME: 300,
  SOURCE_ENERGY_CAPACITY: 3000, SOURCE_ENERGY_NEUTRAL_CAPACITY: 1500,

  STRUCTURE_SPAWN: "spawn", STRUCTURE_EXTENSION: "extension", STRUCTURE_ROAD: "road", STRUCTURE_WALL: "constructedWall",
  STRUCTURE_RAMPART: "rampart", STRUCTURE_KEEPER_LAIR: "keeperLair", STRUCTURE_PORTAL: "portal",
  STRUCTURE_CONTROLLER: "controller", STRUCTURE_LINK: "link", STRUCTURE_STORAGE: "storage", STRUCTURE_TOWER: "tower",
  STRUCTURE_OBSERVER: "observer", STRUCTURE_POWER_BANK: "powerBank", STRUCTURE_POWER_SPAWN: "powerSpawn",
  STRUCTURE_EXTRACTOR: "extractor", STRUCTURE_LAB: "lab", STRUCTURE_TERMINAL: "terminal",
  STRUCTURE_CONTAINER: "container", STRUCTURE_NUKER: "nuker", STRUCTURE_FACTORY: "factory",
  STRUCTURE_INVADER_CORE: "invaderCore",
  OBSTACLE_OBJECT_TYPES: ["spawn", "creep", "powerCreep", "source", "mineral", "deposit", "controller", "constructedWall",
    "extension", "link", "storage", "tower", "observer", "powerSpawn", "powerBank", "lab", "terminal", "nuker", "factory", "invaderCore"],
  CONTROLLER_STRUCTURES: {
    spawn: RCL([0, 1, 1, 1, 1, 1, 1, 2, 3]),
    extension: RCL([0, 0, 5, 10, 20, 30, 40, 50, 60]),
    link: RCL([0, 0, 0, 0, 0, 2, 3, 4, 6]),
    road: RCL([2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500]),
    constructedWall: RCL([0, 0, 2500, 2500, 2500, 2500, 2500, 2500, 2500]),
    rampart: RCL([0, 0, 2500, 2500, 2500, 2500, 2500, 2500, 2500]),
    storage: RCL([0, 0, 0, 0, 1, 1, 1, 1, 1]),
    tower: RCL([0, 0, 0, 1, 1, 2, 2, 3, 6]),
    observer: RCL([0, 0, 0, 0, 0, 0, 0, 0, 1]),
    powerSpawn: RCL([0, 0, 0, 0, 0, 0, 0, 0, 1]),
    extractor: RCL([0, 0, 0, 0, 0, 0, 1, 1, 1]),
    terminal: RCL([0, 0, 0, 0, 0, 0, 1, 1, 1]),
    lab: RCL([0, 0, 0, 0, 0, 0, 3, 6, 10]),
    container: RCL([5, 5, 5, 5, 5, 5, 5, 5, 5]),
    nuker: RCL([0, 0, 0, 0, 0, 0, 0, 0, 1]),
    factory: RCL([0, 0, 0, 0, 0, 0, 0, 1, 1]),
  },
  MAX_CONSTRUCTION_SITES: 100, LINK_CAPACITY: 800, OBSERVER_RANGE: 10, RAMPART_DECAY_AMOUNT: 300,
  TOWER_POWER_ATTACK: 600, TOWER_POWER_HEAL: 400, TOWER_POWER_REPAIR: 800, TOWER_OPTIMAL_RANGE: 5,
  TOWER_FALLOFF_RANGE: 20, TOWER_FALLOFF: 0.75, TOWER_ENERGY_COST: 10,
  LAB_BOOST_ENERGY: 20, LAB_BOOST_MINERAL: 30, LAB_ENERGY_CAPACITY: 2000, LAB_MINERAL_CAPACITY: 3000, LAB_REACTION_AMOUNT: 5,
  POWER_SPAWN_ENERGY_CAPACITY: 5000, POWER_SPAWN_ENERGY_RATIO: 50, POWER_SPAWN_POWER_CAPACITY: 100,
  ORDER_BUY: "buy", ORDER_SELL: "sell",
  RESOURCE_ENERGY: "energy", RESOURCE_POWER: "power", RESOURCE_HYDROGEN: "H", RESOURCE_OXYGEN: "O",
  RESOURCE_UTRIUM: "U", RESOURCE_LEMERGIUM: "L", RESOURCE_KEANIUM: "K", RESOURCE_ZYNTHIUM: "Z", RESOURCE_CATALYST: "X",
  RESOURCE_UTRIUM_BAR: "utrium_bar", RESOURCE_LEMERGIUM_BAR: "lemergium_bar", RESOURCE_ZYNTHIUM_BAR: "zynthium_bar",
  RESOURCE_KEANIUM_BAR: "keanium_bar", RESOURCE_PURIFIER: "purifier", RESOURCE_OXIDANT: "oxidant",
  RESOURCE_REDUCTANT: "reductant",
  REACTIONS: { H: { O: "OH", K: "KH" }, O: { H: "OH" }, K: { H: "KH" }, OH: { GH: "GH2O" }, GH: { OH: "GH2O" } },
  BOOSTS: {}, COMMODITIES: {},
};

// ---------------------------------------------------------------------------
// Positions, path finding, visuals
// ---------------------------------------------------------------------------

const ROOM_RE = /^([WE])(\d+)([NS])(\d+)$/;

function toWorld(name) {
  const m = ROOM_RE.exec(name);
  if (m === null) throw new Error(`bad room name ${name}`);
  const h = Number(m[2]);
  const v = Number(m[4]);
  return { x: m[1] === "W" ? -h - 1 : h, y: m[3] === "N" ? -v - 1 : v };
}

function fromWorld(x, y) {
  return (x < 0 ? `W${-x - 1}` : `E${x}`) + (y < 0 ? `N${-y - 1}` : `S${y}`);
}

const posOf = (t) => t.pos ?? t;

/** Direction constant from (dx, dy), clamped to one step. */
function direction(dx, dy) {
  const sx = Math.sign(dx);
  const sy = Math.sign(dy);
  const table = { "0,-1": 1, "1,-1": 2, "1,0": 3, "1,1": 4, "0,1": 5, "-1,1": 6, "-1,0": 7, "-1,-1": 8 };
  return table[`${sx},${sy}`] ?? 1;
}

export class RoomPosition {
  constructor(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
  }
  getRangeTo(a, b) {
    const p = typeof a === "number" ? { x: a, y: b, roomName: this.roomName } : posOf(a);
    if (p.roomName !== undefined && p.roomName !== this.roomName) return Infinity;
    return Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y));
  }
  inRangeTo(a, b, c) {
    return typeof a === "number" ? this.getRangeTo(a, b) <= c : this.getRangeTo(a) <= b;
  }
  isNearTo(a, b) {
    return typeof a === "number" ? this.getRangeTo(a, b) <= 1 : this.getRangeTo(a) <= 1;
  }
  isEqualTo(a, b) {
    const p = typeof a === "number" ? { x: a, y: b, roomName: this.roomName } : posOf(a);
    return p.x === this.x && p.y === this.y && (p.roomName ?? this.roomName) === this.roomName;
  }
  getDirectionTo(a, b) {
    const p = typeof a === "number" ? { x: a, y: b } : posOf(a);
    return direction(p.x - this.x, p.y - this.y);
  }
  lookFor(type) {
    return activeWorld?.lookAt(this.roomName, type, this.x, this.y) ?? [];
  }
  findInRange(type, range, opts) {
    const room = activeWorld?.rooms.get(this.roomName);
    return room === undefined ? [] : room.find(type, opts).filter((o) => this.getRangeTo(o) <= range);
  }
  findClosestByRange(type, opts) {
    const room = activeWorld?.rooms.get(this.roomName);
    const list = Array.isArray(type) ? type : room === undefined ? [] : room.find(type, opts);
    let best = null;
    for (const o of list) if (best === null || this.getRangeTo(o) < this.getRangeTo(best)) best = o;
    return best;
  }
}

class CostMatrix {
  constructor() {
    this._bits = new Uint8Array(2500);
  }
  get(x, y) {
    return this._bits[x * 50 + y];
  }
  set(x, y, v) {
    this._bits[x * 50 + y] = v;
  }
  clone() {
    const m = new CostMatrix();
    m._bits.set(this._bits);
    return m;
  }
  serialize() {
    return Array.from(this._bits);
  }
  static deserialize(data) {
    const m = new CostMatrix();
    m._bits.set(data);
    return m;
  }
}

/** Straight-line path inside the origin's room toward the first goal (enough for intents). */
const PathFinder = {
  CostMatrix,
  search(origin, goals) {
    const list = Array.isArray(goals) ? goals : [goals];
    const goal = list[0];
    if (goal === undefined) return { path: [], ops: 0, cost: 0, incomplete: true };
    const g = posOf(goal);
    const range = goal.range ?? 0;
    const path = [];
    let { x, y } = origin;
    for (let i = 0; i < 100 && Math.max(Math.abs(g.x - x), Math.abs(g.y - y)) > range && g.roomName === origin.roomName; i++) {
      x += Math.sign(g.x - x);
      y += Math.sign(g.y - y);
      path.push(new RoomPosition(x, y, origin.roomName));
    }
    return { path, ops: path.length, cost: path.length, incomplete: g.roomName !== origin.roomName };
  },
};

class RoomVisual {
  constructor(roomName) {
    this.roomName = roomName;
  }
  getSize() {
    return 0;
  }
}
for (const m of ["text", "rect", "circle", "line", "poly", "clear", "import", "export"]) {
  RoomVisual.prototype[m] = function () {
    return this;
  };
}

// ---------------------------------------------------------------------------
// Stores (resource keys enumerable, methods not — like the engine)
// ---------------------------------------------------------------------------

function makeStore(contents, capacity, energyOnly = false) {
  const store = {};
  for (const [k, v] of Object.entries(contents)) store[k] = v;
  if (store.energy === undefined) store.energy = 0;
  const used = (r) => (r === undefined ? Object.values(store).reduce((a, b) => a + (b ?? 0), 0) : (store[r] ?? 0));
  const cap = (r) => (capacity === null ? null : energyOnly && r !== undefined && r !== "energy" ? null : capacity);
  Object.defineProperties(store, {
    getUsedCapacity: { value: used },
    getCapacity: { value: cap },
    getFreeCapacity: {
      value: (r) => {
        const c = cap(r);
        return c === null ? null : c - (energyOnly ? (store.energy ?? 0) : used());
      },
    },
  });
  return store;
}

// ---------------------------------------------------------------------------
// World
// ---------------------------------------------------------------------------

let activeWorld;
let nextId = 1;
const newId = (prefix) => `${prefix}${(nextId++).toString(16).padStart(6, "0")}`;

const CREEP_ACTIONS = ["move", "moveTo", "moveByPath", "harvest", "transfer", "withdraw", "pickup", "build", "repair",
  "upgradeController", "claimController", "attackController", "reserveController", "attack", "rangedAttack",
  "rangedMassAttack", "heal", "rangedHeal", "say", "drop", "dismantle", "signController", "boost"];

class ConstructionSite {
  constructor(props) {
    Object.assign(this, props);
  }
}

class MockRoom {
  constructor(world, name, opts) {
    this.world = world;
    this.name = name;
    this.energyAvailable = opts.energy ?? 300;
    this.energyCapacityAvailable = opts.capacity ?? 300;
    this.visual = new RoomVisual(name);
    this.structures = [];
    this.sources = [];
    this.minerals = [];
    this.sites = [];
    this.controller = undefined;
    this.storage = undefined;
    this.terminal = undefined;
  }
  get memory() {
    const mem = this.world.Memory;
    mem.rooms ??= {};
    return (mem.rooms[this.name] ??= {});
  }
  creeps() {
    return Object.values(this.world.creeps).filter((c) => c.room === this);
  }
  find(type, opts) {
    const me = this.world.username;
    const structs = this.controller !== undefined ? [...this.structures, this.controller] : [...this.structures];
    let list;
    switch (type) {
      case CONSTANTS.FIND_STRUCTURES: list = structs; break;
      case CONSTANTS.FIND_MY_STRUCTURES: list = structs.filter((s) => s.my === true); break;
      case CONSTANTS.FIND_HOSTILE_STRUCTURES: list = structs.filter((s) => s.owner !== undefined && s.my === false); break;
      case CONSTANTS.FIND_MY_SPAWNS: list = this.structures.filter((s) => s.structureType === "spawn" && s.my); break;
      case CONSTANTS.FIND_SOURCES:
      case CONSTANTS.FIND_SOURCES_ACTIVE: list = [...this.sources]; break;
      case CONSTANTS.FIND_MINERALS: list = [...this.minerals]; break;
      case CONSTANTS.FIND_CREEPS: list = this.creeps(); break;
      case CONSTANTS.FIND_MY_CREEPS: list = this.creeps().filter((c) => c.owner.username === me); break;
      case CONSTANTS.FIND_HOSTILE_CREEPS: list = this.creeps().filter((c) => c.owner.username !== me); break;
      case CONSTANTS.FIND_CONSTRUCTION_SITES:
      case CONSTANTS.FIND_MY_CONSTRUCTION_SITES: list = [...this.sites]; break;
      default: list = [];
    }
    const filter = opts?.filter;
    if (typeof filter === "function") return list.filter(filter);
    if (filter !== undefined && filter !== null) {
      return list.filter((o) => Object.entries(filter).every(([k, v]) => o[k] === v));
    }
    return list;
  }
  lookForAt(type, x, y) {
    const p = typeof x === "number" ? { x, y } : posOf(x);
    return this.world.lookAt(this.name, type, p.x, p.y);
  }
  getTerrain() {
    return this.world.terrain(this.name);
  }
  getEventLog() {
    return [];
  }
  getPositionAt(x, y) {
    return new RoomPosition(x, y, this.name);
  }
  createConstructionSite(x, y, structureType, name) {
    const p = typeof x === "number" ? { x, y } : posOf(x);
    const type = typeof x === "number" ? structureType : y;
    const site = new ConstructionSite({
      id: newId("site"), structureType: type, pos: new RoomPosition(p.x, p.y, this.name), my: true,
      owner: { username: this.world.username }, progress: 0, progressTotal: type === "road" ? 300 : type === "lab" ? 50_000 : type === "terminal" ? 100_000 : 3000,
      room: this, name,
    });
    this.sites.push(site);
    this.world.byId.set(site.id, site);
    this.world.intents.push({ kind: "createConstructionSite", room: this.name, x: p.x, y: p.y, structureType: type });
    return CONSTANTS.OK;
  }
}

export class World {
  /**
   * @param {{ time?: number, gcl?: number, username?: string, status?: Record<string, string> }} [opts]
   *   status: per-room Game.map.getRoomStatus().status overrides (default "normal").
   */
  constructor(opts = {}) {
    this.time = opts.time ?? 1000;
    this.gclLevel = opts.gcl ?? 1;
    this.username = opts.username ?? "me";
    this.status = opts.status ?? {};
    this.rooms = new Map();
    this.creeps = {};
    this.spawns = {};
    this.byId = new Map();
    this.intents = [];
    this.logs = [];
    this.Memory = { creeps: {}, rooms: {}, settings: {} };
    this.terrains = new Map();
    this.cpuUsed = 0;
  }

  /** An owned room with a controller at `rcl` (opts.controller: false → none, e.g. a highway). */
  room(name, opts = {}) {
    const room = new MockRoom(this, name, opts);
    if (opts.controller !== false) {
      const mine = opts.owner === undefined ? (opts.rcl ?? 0) > 0 : opts.owner === this.username;
      room.controller = {
        id: newId("ctl"), structureType: "controller", pos: new RoomPosition(opts.controllerX ?? 25, opts.controllerY ?? 10, name),
        my: mine, level: opts.rcl ?? 0, progress: 0, progressTotal: 45000, room,
        owner: mine ? { username: this.username } : opts.owner !== undefined ? { username: opts.owner } : undefined,
        reservation: undefined, safeMode: undefined, safeModeAvailable: 1, safeModeCooldown: undefined,
        ticksToDowngrade: 20000, upgradeBlocked: undefined, isActive: () => true, activateSafeMode: () => CONSTANTS.OK,
      };
      this.byId.set(room.controller.id, room.controller);
    }
    this.rooms.set(name, room);
    return room;
  }

  structure(room, structureType, x, y, props = {}) {
    const s = {
      id: newId(structureType.slice(0, 3)), structureType, pos: new RoomPosition(x, y, room.name), room,
      hits: props.hits ?? 1000, hitsMax: props.hitsMax ?? 1000,
      my: ["road", "container", "constructedWall"].includes(structureType) ? undefined : true,
      owner: ["road", "container", "constructedWall"].includes(structureType) ? undefined : { username: this.username },
      isActive: () => true, cooldown: 0,
    };
    if (props.store !== undefined || ["spawn", "extension", "tower", "storage", "container", "link", "terminal"].includes(structureType)) {
      const caps = { spawn: 300, extension: 50, tower: 1000, storage: 1_000_000, container: 2000, link: 800, terminal: 300_000 };
      const energyOnly = ["spawn", "extension", "tower", "link"].includes(structureType);
      s.store = makeStore(props.store ?? {}, props.capacity ?? caps[structureType] ?? null, energyOnly);
    }
    if (structureType === "spawn") {
      s.name = props.name ?? `Spawn${Object.keys(this.spawns).length + 1}`;
      s.spawning = null;
      s.spawnCreep = (body, name, spawnOpts) => {
        this.intents.push({ kind: "spawnCreep", room: room.name, spawn: s.name, body: [...body], name, memory: spawnOpts?.memory });
        return CONSTANTS.OK;
      };
      this.spawns[s.name] = s;
    }
    if (structureType === "storage") room.storage = s;
    if (structureType === "terminal") {
      room.terminal = s;
      s.send = (...args) => {
        this.intents.push({ kind: "send", structure: s.id, args });
        return CONSTANTS.OK;
      };
    }
    if (structureType === "tower") {
      for (const action of ["attack", "heal", "repair"]) {
        s[action] = (target) => {
          this.intents.push({ kind: `tower.${action}`, structure: s.id, target: target.id });
          return CONSTANTS.OK;
        };
      }
    }
    if (structureType === "rampart") s.ticksToDecay = props.ticksToDecay ?? 100;
    if (structureType === "lab") {
      s.store = makeStore(props.store ?? {}, CONSTANTS.LAB_MINERAL_CAPACITY);
      Object.defineProperty(s, "mineralType", { get: () => Object.keys(s.store).find((r) => r !== "energy" && s.store[r] > 0) ?? null });
      s.runReaction = (a, b) => {
        if (!s.pos.inRangeTo(a, 2) || !s.pos.inRangeTo(b, 2)) return CONSTANTS.ERR_NOT_IN_RANGE;
        const product = CONSTANTS.REACTIONS[a.mineralType]?.[b.mineralType];
        if (product === undefined) return CONSTANTS.ERR_INVALID_ARGS;
        this.intents.push({ kind: "runReaction", structure: s.id, product });
        return CONSTANTS.OK;
      };
    }
    if (structureType === "link") s.transferEnergy = () => CONSTANTS.OK;
    room.structures.push(s);
    this.byId.set(s.id, s);
    return s;
  }

  source(room, x, y) {
    const s = { id: newId("src"), pos: new RoomPosition(x, y, room.name), energy: 3000, energyCapacity: 3000, ticksToRegeneration: 300, room };
    room.sources.push(s);
    this.byId.set(s.id, s);
    return s;
  }

  mineral(room, x, y, mineralType) {
    const m = { id: newId("min"), pos: new RoomPosition(x, y, room.name), room, mineralType, mineralAmount: 10_000 };
    this.byId.set(m.id, m);
    room.minerals.push(m);
    return m;
  }

  /** A creep of ours. opts.body: list of part names; opts.memory merged over { role, home }. */
  creep(room, name, opts = {}) {
    const body = (opts.body ?? ["work", "carry", "move"]).map((type) => ({ type, hits: 100 }));
    const world = this;
    this.Memory.creeps[name] = { role: opts.role ?? "harvester", home: opts.home ?? room.name, ...(opts.memory ?? {}) };
    const c = {
      id: newId("crp"), name, my: true, owner: { username: this.username }, room,
      pos: new RoomPosition(opts.x ?? 25, opts.y ?? 25, room.name), body, spawning: false, fatigue: 0,
      ticksToLive: opts.ticksToLive ?? 1000, hits: body.length * 100, hitsMax: body.length * 100,
      store: makeStore(opts.store ?? {}, body.filter((p) => p.type === "carry").length * 50),
      get memory() {
        return world.Memory.creeps[name];
      },
      set memory(v) {
        world.Memory.creeps[name] = v;
      },
      getActiveBodyparts: (t) => body.filter((p) => p.type === t && p.hits > 0).length,
      suicide: () => {
        world.intents.push({ kind: "suicide", creep: name });
        return CONSTANTS.OK;
      },
    };
    for (const m of CREEP_ACTIONS) {
      c[m] = (...args) => {
        world.intents.push({ kind: m, creep: name, args });
        return CONSTANTS.OK;
      };
    }
    this.creeps[name] = c;
    this.byId.set(c.id, c);
    return c;
  }

  terrain(name) {
    let t = this.terrains.get(name);
    if (t === undefined) {
      t = { get: () => 0, getRawBuffer: () => new Uint8Array(2500) };
      this.terrains.set(name, t);
    }
    return t;
  }

  lookAt(roomName, type, x, y) {
    const room = this.rooms.get(roomName);
    if (room === undefined) return [];
    const at = (o) => o.pos.x === x && o.pos.y === y;
    if (type === CONSTANTS.LOOK_CREEPS) return room.creeps().filter(at);
    if (type === CONSTANTS.LOOK_STRUCTURES) return room.structures.filter(at);
    if (type === CONSTANTS.LOOK_CONSTRUCTION_SITES) return room.sites.filter(at);
    return [];
  }

  intentsOf(kind) {
    return this.intents.filter((i) => i.kind === kind);
  }

  /** "[ERROR …" lines the bot printed (logError). */
  errors() {
    return this.logs.filter((l) => l.includes("[ERROR"));
  }

  #game() {
    const world = this;
    const rooms = {};
    for (const [name, room] of this.rooms) rooms[name] = room;
    const linear = (a, b) => {
      const p = toWorld(a);
      const q = toWorld(b);
      return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
    };
    return {
      get time() {
        return world.time;
      },
      rooms, creeps: this.creeps, spawns: this.spawns, structures: {}, constructionSites: {}, flags: {},
      shard: { name: "shard0", type: "normal", ptr: false },
      gcl: { level: this.gclLevel, progress: 0, progressTotal: 1_000_000 },
      gpl: { level: 0, progress: 0, progressTotal: 1000 },
      cpu: {
        limit: 20, tickLimit: 500, bucket: 5000,
        getUsed: () => (world.cpuUsed += 0.01),
        generatePixel: () => CONSTANTS.OK,
      },
      market: {
        credits: 0, orders: {}, incomingTransactions: [], outgoingTransactions: [],
        getAllOrders: () => [], getHistory: () => [], calcTransactionCost: () => 0, deal: () => CONSTANTS.OK,
      },
      map: {
        getRoomTerrain: (name) => world.terrain(name),
        getRoomStatus: (name) => {
          toWorld(name); // throws for non-room names, like the engine
          return { status: world.status[name] ?? "normal", timestamp: null };
        },
        getRoomLinearDistance: linear,
        describeExits: (name) => {
          const { x, y } = toWorld(name);
          return { 1: fromWorld(x, y - 1), 3: fromWorld(x + 1, y), 5: fromWorld(x, y + 1), 7: fromWorld(x - 1, y) };
        },
        findRoute: (from, to) => {
          const out = [];
          let { x, y } = toWorld(from);
          const goal = toWorld(to);
          while (x !== goal.x || y !== goal.y) {
            let exit;
            if (x !== goal.x) {
              exit = x < goal.x ? 3 : 7;
              x += Math.sign(goal.x - x);
            } else {
              exit = y < goal.y ? 5 : 1;
              y += Math.sign(goal.y - y);
            }
            out.push({ exit, room: fromWorld(x, y) });
          }
          return out;
        },
      },
      getObjectById: (id) => world.byId.get(id) ?? null,
      notify: () => undefined,
    };
  }

  /** Evaluate the selected format in a fresh context. */
  load(production = false) {
    activeWorld = this;
    const world = this;
    const Memory = this.Memory;
    const RawMemory = { segments: {}, foreignSegment: undefined, setActiveSegments: () => undefined, _parsed: Memory, get: () => "{}", set: () => undefined };
    const sandbox = {
      ...CONSTANTS,
      RoomPosition, PathFinder: { ...PathFinder }, RoomVisual, ConstructionSite, Memory, RawMemory,
      Game: this.#game(),
      console: { log: (...a) => world.logs.push(a.join(" ")) },
    };
    sandbox.global = sandbox;
    const ctx = vm.createContext(sandbox);
    const bot = loadBot(ctx, production);
    this.ctx = ctx;
    return { bot, ctx };
  }

  /** Advance one tick: Game.time += 1 (the world keeps its objects; intents/logs accumulate). */
  tick() {
    this.time++;
    activeWorld = this;
  }
}
