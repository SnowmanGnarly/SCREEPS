// Per-tick room snapshot. Every room runs each `find` below once per tick, then roles,
// SpawnManager and ConstructionManager all read the classified lists from here.
// Memoized by Game.time in heap: a global reset simply rebuilds it on first access.
//
// `pickups` / `deliveries` are per-tick reservations (object id → energy promised by creeps
// that already decided this tick), so two haulers don't chase the same extension or pile.

import { CONFIG } from "../config";
import { roomSources, roomStatic } from "../utils/heap";

export type EnergyPile = Resource<RESOURCE_ENERGY> | Tombstone | Ruin;
export type EnergyStore = StructureContainer | StructureStorage | StructureLink | StructureTerminal;

export interface RoomState {
  tick: number;
  room: Room;
  rcl: number;
  sources: Source[];
  spawns: StructureSpawn[];
  extensions: StructureExtension[];
  towers: StructureTower[];
  storage: StructureStorage | undefined;
  containers: StructureContainer[];
  /** Built containers within range 1 of a source. */
  sourceContainers: Map<Id<Source>, StructureContainer>;
  /** Built container within range 3 of the controller (and not a source container). */
  controllerContainer: StructureContainer | undefined;
  /** Our construction sites in this room. */
  sites: ConstructionSite[];
  /** Dropped energy, tombstones and ruins worth picking up. */
  piles: EnergyPile[];
  roadCount: number;
  /** Our (or neutral) structures below CONFIG.economy.repairBelow, walls/ramparts excluded. */
  damaged: Structure[];
  /** Destructible walls and our ramparts. */
  fortifications: Array<StructureWall | StructureRampart>;
  /** Hostile creeps in the room (allies excluded). */
  hostiles: Creep[];
  /** Our links, and the classified ones (a link has at most one role, checked in this order): */
  links: StructureLink[];
  /** ...within 3 of the controller (upgraders stand next to it), */
  controllerLink: StructureLink | undefined;
  /** ...else within 2 of storage, */
  hubLink: StructureLink | undefined;
  /** ...else within 2 of a source. */
  sourceLinks: Map<Id<Source>, StructureLink>;
  terminal: StructureTerminal | undefined;
  extractor: StructureExtractor | undefined;
  /** The room's mineral (resolved from the heap-cached id). */
  mineral: Mineral | undefined;
  /** Our ramparts (also included in `fortifications`). */
  ramparts: StructureRampart[];
  /** Our labs (classification into input/reaction/boost labs lives in LabManager). */
  labs: StructureLab[];
  observer: StructureObserver | undefined;
  /** RCL 8 power spawn (EndgameManager runs it). */
  powerSpawn: StructurePowerSpawn | undefined;
  /** RCL 7+ factory (EndgameManager compresses minerals into bars). */
  factory: StructureFactory | undefined;
  /**
   * Per tick: the terminal already has an action this tick (send / deal). A terminal can act
   * once per tick and then cools down, so TerminalManager, MarketManager and LabManager check and
   * set this instead of colliding.
   */
  terminalUsed: boolean;
  /** All structures in the room (used to invalidate cached cost matrices). */
  structureCount: number;
  pickups: Map<string, number>;
  deliveries: Map<string, number>;
}

const states = new Map<string, RoomState>();

function buildState(room: Room): RoomState {
  const sources = roomSources(room);
  const ctl = room.controller;
  const state: RoomState = {
    tick: Game.time,
    room,
    rcl: ctl?.my ? ctl.level : 0,
    sources,
    spawns: [],
    extensions: [],
    towers: [],
    storage: room.storage,
    containers: [],
    sourceContainers: new Map(),
    controllerContainer: undefined,
    sites: room.find(FIND_MY_CONSTRUCTION_SITES),
    piles: [],
    roadCount: 0,
    damaged: [],
    fortifications: [],
    hostiles: room.find(FIND_HOSTILE_CREEPS, {
      filter: (c) => !CONFIG.defense.allies.includes(c.owner.username),
    }),
    links: [],
    controllerLink: undefined,
    hubLink: undefined,
    sourceLinks: new Map(),
    terminal: room.terminal?.my === true ? room.terminal : undefined,
    extractor: undefined,
    mineral: undefined,
    ramparts: [],
    labs: [],
    observer: undefined,
    powerSpawn: undefined,
    factory: undefined,
    terminalUsed: false,
    structureCount: 0,
    pickups: new Map(),
    deliveries: new Map(),
  };

  const structures = room.find(FIND_STRUCTURES);
  state.structureCount = structures.length;
  const repairBelow = CONFIG.economy.repairBelow;
  for (const s of structures) {
    if (
      s.hitsMax > 0 &&
      s.hits < s.hitsMax * repairBelow &&
      s.structureType !== STRUCTURE_WALL &&
      s.structureType !== STRUCTURE_RAMPART &&
      (!("my" in s) || s.my)
    ) {
      state.damaged.push(s);
    }
    switch (s.structureType) {
      case STRUCTURE_SPAWN:
        if (s.my) state.spawns.push(s);
        break;
      case STRUCTURE_EXTENSION:
        // No isActive() here: it rescans structures per call and only matters after a downgrade.
        if (s.my) state.extensions.push(s);
        break;
      case STRUCTURE_TOWER:
        if (s.my) state.towers.push(s);
        break;
      case STRUCTURE_CONTAINER:
        state.containers.push(s);
        break;
      case STRUCTURE_ROAD:
        state.roadCount++;
        break;
      case STRUCTURE_WALL:
        // Novice/respawn-zone border walls are indestructible (no hits): skip them.
        if (s.hitsMax > 0) state.fortifications.push(s);
        break;
      case STRUCTURE_RAMPART:
        if (s.my) {
          state.fortifications.push(s);
          state.ramparts.push(s);
        }
        break;
      case STRUCTURE_LINK:
        if (s.my) state.links.push(s);
        break;
      case STRUCTURE_EXTRACTOR:
        if (s.my) state.extractor = s;
        break;
      case STRUCTURE_LAB:
        if (s.my) state.labs.push(s);
        break;
      case STRUCTURE_OBSERVER:
        if (s.my) state.observer = s;
        break;
      case STRUCTURE_POWER_SPAWN:
        if (s.my) state.powerSpawn = s;
        break;
      case STRUCTURE_FACTORY:
        if (s.my) state.factory = s;
        break;
      default:
        break;
    }
  }

  // Nearest candidate wins each role (old-bot rooms can have two links near the controller).
  const unassigned = new Set(state.links);
  const nearest = (target: RoomPosition, range: number): StructureLink | undefined => {
    let best: StructureLink | undefined;
    let bestRange = Infinity;
    for (const l of unassigned) {
      const r = l.pos.getRangeTo(target);
      if (r <= range && r < bestRange) {
        best = l;
        bestRange = r;
      }
    }
    if (best !== undefined) unassigned.delete(best);
    return best;
  };
  if (ctl !== undefined) state.controllerLink = nearest(ctl.pos, 3);
  if (state.storage !== undefined) state.hubLink = nearest(state.storage.pos, 2);
  for (const src of sources) {
    const l = nearest(src.pos, 2);
    if (l !== undefined) state.sourceLinks.set(src.id, l);
  }
  // Old-bot layouts: no link within 2 of storage. The nearest leftover link (never a controller or
  // source link — those are taken above) within CONFIG.links.hubFallbackRange becomes the hub, so
  // source links still have somewhere to send instead of filling up and stopping for good.
  if (state.storage !== undefined && state.hubLink === undefined) {
    state.hubLink = nearest(state.storage.pos, CONFIG.links.hubFallbackRange);
  }

  const mineralId = roomStatic(room).mineralId;
  if (mineralId !== undefined) state.mineral = Game.getObjectById(mineralId) ?? undefined;

  for (const c of state.containers) {
    const source = sources.find((src) => c.pos.isNearTo(src));
    if (source !== undefined) {
      if (!state.sourceContainers.has(source.id)) state.sourceContainers.set(source.id, c);
    } else if (ctl !== undefined && state.controllerContainer === undefined && c.pos.inRangeTo(ctl, 3)) {
      state.controllerContainer = c;
    }
  }

  const min = CONFIG.economy.pickupMin;
  for (const r of room.find(FIND_DROPPED_RESOURCES)) {
    if (r.resourceType === RESOURCE_ENERGY && r.amount >= min) state.piles.push(r as Resource<RESOURCE_ENERGY>);
  }
  for (const t of room.find(FIND_TOMBSTONES)) {
    if (t.store.getUsedCapacity(RESOURCE_ENERGY) >= min) state.piles.push(t);
  }
  for (const r of room.find(FIND_RUINS)) {
    if (r.store.getUsedCapacity(RESOURCE_ENERGY) >= min) state.piles.push(r);
  }

  return state;
}

/** Snapshot for a visible room, built at most once per tick. */
export function getRoomState(room: Room): RoomState {
  const cached = states.get(room.name);
  if (cached !== undefined && cached.tick === Game.time) return cached;
  const state = buildState(room);
  states.set(room.name, state);
  if (states.size > 50) {
    for (const [name, s] of states) if (s.tick !== Game.time) states.delete(name);
  }
  return state;
}

/** No source container or source link yet: the room still runs on mobile harvesting. */
export function isBootstrap(state: RoomState): boolean {
  return state.sourceContainers.size === 0 && state.sourceLinks.size === 0;
}

// ---------------------------------------------------------------------------
// Energy accounting + per-tick claims
// ---------------------------------------------------------------------------

export function pileEnergy(p: EnergyPile): number {
  return "amount" in p ? p.amount : p.store.getUsedCapacity(RESOURCE_ENERGY);
}

/** Energy still up for grabs in a pile/store after this tick's claims. */
export function availableEnergy(state: RoomState, obj: EnergyPile | EnergyStore): number {
  const total = "store" in obj ? obj.store.getUsedCapacity(RESOURCE_ENERGY) : obj.amount;
  return total - (state.pickups.get(obj.id) ?? 0);
}

/** Anything with an id and a store we can deliver energy into (structures and creeps). */
export interface EnergySink {
  id: string;
  store: { getFreeCapacity(resource?: ResourceConstant): number | null };
}

/** Free energy capacity of a sink after this tick's claims. */
export function freeCapacity(state: RoomState, obj: EnergySink): number {
  return (obj.store.getFreeCapacity(RESOURCE_ENERGY) ?? 0) - (state.deliveries.get(obj.id) ?? 0);
}

export function claimPickup(state: RoomState, id: string, amount: number): void {
  state.pickups.set(id, (state.pickups.get(id) ?? 0) + amount);
}

export function claimDelivery(state: RoomState, id: string, amount: number): void {
  state.deliveries.set(id, (state.deliveries.get(id) ?? 0) + amount);
}

export function storageEnergy(state: RoomState): number {
  return state.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
}

export function terminalEnergy(state: RoomState): number {
  return state.terminal?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
}

/** False when a storage exists but sits below its reserve floor: non-essential spending pauses. */
export function reserveOk(state: RoomState): boolean {
  return state.storage === undefined || storageEnergy(state) >= CONFIG.storage.reserveFloor;
}

/** Structures the economy can do without: their sites are only worked on while luxuryBuildOk. */
const LUXURY_SITES: ReadonlySet<string> = new Set(["lab", "observer", "powerSpawn", "nuker", "factory"]);

export function isLuxurySite(site: ConstructionSite): boolean {
  return LUXURY_SITES.has(site.structureType);
}

/**
 * Luxury sites (a lab alone is 50k energy) get builders only while storage holds at least
 * CONFIG.storage.surplus, so they never drain an economy that needs the energy elsewhere.
 */
export function luxuryBuildOk(state: RoomState): boolean {
  return state.storage === undefined || storageEnergy(state) >= CONFIG.storage.surplus;
}

interface ConstructionFunding {
  tick: number;
  site?: ConstructionSite;
}

const fundedConstruction = new Map<string, ConstructionFunding>();

/** Select one terminal or lab per room. A started project has a lower pause threshold. */
export function constructionProject(state: RoomState): ConstructionSite | undefined {
  const name = state.room.name;
  const previous = fundedConstruction.get(name);
  if (previous?.tick === state.tick) return previous.site;

  const site = state.sites.find((s) => s.structureType === STRUCTURE_TERMINAL)
    ?? (state.terminal !== undefined ? state.sites.find((s) => s.structureType === STRUCTURE_LAB) : undefined);
  let funded: ConstructionSite | undefined;
  if (site !== undefined && state.storage !== undefined) {
    const ongoing = previous?.site?.id === site.id;
    const floor = site.structureType === STRUCTURE_TERMINAL
      ? ongoing ? CONFIG.storage.terminalBuildStop : CONFIG.storage.terminalBuildStart
      : ongoing ? CONFIG.labs.buildStopStorage : CONFIG.labs.buildMinStorage;
    if (storageEnergy(state) >= floor) funded = site;
  }
  fundedConstruction.set(name, { tick: state.tick, site: funded });
  return funded;
}

/** Keep saving while a terminal is paused or the first reaction cluster is being established. */
export function prioritizesInfrastructure(state: RoomState): boolean {
  if (constructionProject(state) !== undefined) return true;
  if (state.storage === undefined || state.rcl < CONFIG.labs.fromRcl) return false;
  if (state.terminal === undefined) return state.sites.some((s) => s.structureType === STRUCTURE_TERMINAL);
  const firstCluster = Math.min(3, CONFIG.labs.maxLabs, CONTROLLER_STRUCTURES[STRUCTURE_LAB][state.rcl] ?? 0);
  return state.labs.length < firstCluster;
}

/** Share the construction budget between site selection and spawn demand. */
export function siteDeferred(state: RoomState, site: ConstructionSite): boolean {
  if (site.structureType === STRUCTURE_TERMINAL || site.structureType === STRUCTURE_LAB) {
    return constructionProject(state)?.id !== site.id;
  }
  return isLuxurySite(site) && !luxuryBuildOk(state);
}

/** Repairs that go ahead even on a low reserve: everything except roads, walls and ramparts. */
export function isEssentialRepair(s: Structure): boolean {
  return s.structureType !== STRUCTURE_ROAD && s.structureType !== STRUCTURE_WALL && s.structureType !== STRUCTURE_RAMPART;
}

/** Total energy sitting in containers and storage. */
export function storedEnergy(state: RoomState): number {
  let total = state.storage?.store.getUsedCapacity(RESOURCE_ENERGY) ?? 0;
  for (const c of state.containers) total += c.store.getUsedCapacity(RESOURCE_ENERGY);
  return total;
}
