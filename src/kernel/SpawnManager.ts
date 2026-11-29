// Priority-weighted spawn queue + emergency zero-creep recovery.
//
// The queue is rebuilt from demand every tick (never persisted), so a global reset or a
// Memory wipe can't leave it stale. Requests are sorted by priority; the top one spawns as
// soon as the room can afford it, and lower priorities never jump ahead to steal its energy.
// Each extra creep of a role is weighted lower than the first, so roles interleave.

import { CONFIG } from "../config";
import { type Body, type BodyKind, bodyCost, bodyFor } from "../utils/bodyBuilder";
import { roomStatic } from "../utils/heap";
import { logError, logInfo, logWarn } from "../utils/logger";
import { count } from "../utils/telemetry";
import type { RoomCreeps } from "./creepIndex";
import { defenderRequests } from "./DefenseManager";
import { expansionRequests } from "./ExpansionManager";
import { scoutRequests } from "./IntelManager";
import { remoteRequests } from "./RemoteManager";
import {
  constructionProject,
  getRoomState,
  isEssentialRepair,
  prioritizesInfrastructure,
  reserveOk,
  type RoomState,
  siteDeferred,
  storageEnergy,
  storedEnergy,
} from "./roomState";
import { countsTowardTarget, roleList, type SpawnRequest, weight } from "./spawnTypes";
import { mineralRequests } from "./TerminalManager";

type DemandSource = (state: RoomState, creeps: RoomCreeps | undefined) => SpawnRequest[];

/** Out-of-room demand, added after the home economy. Each source is isolated by try/catch. */
const EXTRA_DEMAND: ReadonlyArray<[string, DemandSource]> = [
  ["defense", defenderRequests],
  ["scout", scoutRequests],
  ["remote", remoteRequests],
  ["expansion", expansionRequests],
  ["mineral", mineralRequests],
];

export type { SpawnRequest } from "./spawnTypes";

/** Upgrader count and body cap. With storage they follow its energy; before it, Phase 2 rules. */
function upgraderPlan(state: RoomState): { target: number; maxRepeats?: number } {
  const eco = CONFIG.economy;
  const cfg = CONFIG.storage;
  if (state.storage === undefined) {
    if (state.rcl <= 1) return { target: eco.rcl1Upgraders };
    let target = state.sites.length > 0 ? 1 : 2;
    if (storedEnergy(state) > eco.upgraderSurplus) target++;
    return { target: Math.min(target, eco.maxUpgraders) };
  }
  if (prioritizesInfrastructure(state)) return { target: 1, maxRepeats: cfg.lowUpgraderRepeats };
  const e = storageEnergy(state);
  if (e < cfg.reserveFloor) return { target: 1, maxRepeats: cfg.lowUpgraderRepeats };
  if (e <= cfg.surplus) return { target: state.sites.length > 0 ? 1 : 2, maxRepeats: cfg.midUpgraderRepeats };
  const extra = 1 + Math.floor((e - cfg.surplus) / cfg.surplusStep);
  return { target: Math.min(eco.maxUpgraders, (state.sites.length > 0 ? 1 : 2) + extra) };
}

/** Last computed queue per room, for the HUD. Heap only. */
const previews = new Map<string, { tick: number; roles: RoleName[] }>();

export function queuePreview(roomName: string): RoleName[] {
  const p = previews.get(roomName);
  return p !== undefined && Game.time - p.tick <= 1 ? p.roles : [];
}

function workParts(creeps: Creep[]): number {
  let n = 0;
  for (const c of creeps) n += c.getActiveBodyparts(WORK);
  return n;
}

/** Source with the fewest assigned WORK parts; ties go to the one nearest the spawn. */
function pickSource(state: RoomState, harvesters: Creep[]): Source | undefined {
  const anchor = state.spawns[0]?.pos;
  let best: Source | undefined;
  let bestWork = Infinity;
  let bestRange = Infinity;
  for (const s of state.sources) {
    const work = workParts(harvesters.filter((c) => c.memory.sourceId === s.id));
    const range = anchor ? anchor.getRangeTo(s) : 0;
    if (work < bestWork || (work === bestWork && range < bestRange)) {
      best = s;
      bestWork = work;
      bestRange = range;
    }
  }
  return best;
}

function buildRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  const home = state.room.name;
  const eco = CONFIG.economy;
  const requests: SpawnRequest[] = [];
  const slots = roomStatic(state.room).sourceSlots;

  // Harvesters — per source.
  const harvesters = roleList(creeps, "harvester");
  for (const source of state.sources) {
    const assigned = harvesters.filter((c) => c.memory.sourceId === source.id && countsTowardTarget(c));
    const sourceSlots = slots[source.id] ?? 1;
    const memory: CreepMemory = { role: "harvester", home, working: false, sourceId: source.id };
    // Static mining needs somewhere to put the energy: a container or a source link.
    if (state.sourceContainers.has(source.id) || state.sourceLinks.has(source.id)) {
      const max = Math.min(sourceSlots, eco.staticHarvestersPerSource);
      if (workParts(assigned) < SOURCE_ENERGY_CAPACITY / ENERGY_REGEN_TIME / HARVEST_POWER && assigned.length < max) {
        // With a source link the miner needs a CARRY to hand energy to it.
        const kind: BodyKind = state.sourceLinks.has(source.id) ? "linkHarvester" : "staticHarvester";
        requests.push({ role: "harvester", kind, priority: weight(100, 80, assigned.length), memory });
      }
    } else {
      const max = Math.min(sourceSlots, eco.mobileHarvestersPerSource);
      for (let n = assigned.length; n < max; n++) {
        requests.push({ role: "harvester", kind: "worker", priority: weight(100, 80, n), memory: { ...memory } });
      }
    }
  }

  // Haulers — only once there is a source container to haul from.
  // Haulers once anything static is mined: a source container or a source link (old-bot rooms
  // can have links but no containers — the hub link and storage still need a hauler).
  const containers = state.sourceContainers.size;
  if (containers > 0 || state.sourceLinks.size > 0) {
    let backlog = 0;
    for (const c of state.sourceContainers.values()) backlog += c.store.getUsedCapacity(RESOURCE_ENERGY);
    const filler = state.storage !== undefined ? CONFIG.storage.fillerHaulers : 0;
    const target = Math.min(eco.maxHaulers, Math.max(1, containers + filler + (backlog > eco.haulerBacklog ? 1 : 0)));
    const haulers = roleList(creeps, "hauler");
    const live = haulers.filter(countsTowardTarget).length;
    const kind: BodyKind = state.roadCount >= eco.roadsForRoadHaulers ? "hauler" : "haulerOffroad";
    for (let n = live; n < target; n++) {
      requests.push({
        role: "hauler",
        kind,
        priority: weight(95, 70, n),
        memory: { role: "hauler", home, working: false },
        urgent: n === 0 && haulers.length === 0,
      });
    }
  }

  // Upgraders — always at least one (controller downgrade protection); scaled by storage energy.
  {
    const plan = upgraderPlan(state);
    const have = roleList(creeps, "upgrader").length;
    // WORK-heavy upgraders only when energy is delivered next to the controller (container or link).
    // A controller link only counts once something can feed it (a source link or the hub link).
    const linkFed = state.controllerLink !== undefined && (state.sourceLinks.size > 0 || state.hubLink !== undefined);
    const fed = state.controllerContainer !== undefined || linkFed;
    const kind: BodyKind = fed ? "upgrader" : "worker";
    for (let n = have; n < plan.target; n++) {
      const req: SpawnRequest = {
        role: "upgrader",
        kind,
        priority: weight(60, 30, n),
        memory: { role: "upgrader", home, working: false },
      };
      if (plan.maxRepeats !== undefined) req.maxRepeats = plan.maxRepeats;
      requests.push(req);
    }
  }

  // Builders — scale with outstanding build work. A repair-only builder is spawned only while
  // the room has no towers (towers take over upkeep) and only for repairs the reserve allows.
  {
    let target = 0;
    const sites = state.sites.filter((s) => !siteDeferred(state, s));
    if (sites.length > 0) {
      let remaining = 0;
      for (const s of sites) remaining += s.progressTotal - s.progress;
      target = Math.min(eco.maxBuilders, 1 + Math.floor(remaining / eco.buildPerBuilder));
    } else if (state.towers.length === 0 && state.damaged.some((s) => reserveOk(state) || isEssentialRepair(s))) {
      target = 1;
    }
    // Storage running low: one builder at most, and smaller bodies below the surplus line, so more
    // of the income reaches storage (a builder spends up to 5 energy per WORK part per tick).
    const stored = state.storage !== undefined ? storageEnergy(state) : undefined;
    if (stored !== undefined && stored < CONFIG.storage.reserveFloor) target = Math.min(target, 1);
    const project = constructionProject(state);
    if (project !== undefined) target = Math.min(target, 1);
    const small = stored !== undefined && stored < CONFIG.storage.surplus;
    const cap = project !== undefined ? CONFIG.storage.projectBuilderRepeats : small ? eco.lowStorageBuilderRepeats : undefined;
    const have = roleList(creeps, "builder").length;
    for (let n = have; n < target; n++) {
      requests.push({
        role: "builder",
        kind: "worker",
        priority: weight(50, 40, n),
        memory: { role: "builder", home, working: false },
        ...(cap !== undefined ? { maxRepeats: cap } : {}),
      });
    }
  }

  // Scouts, remote mining, expansion: a bug in any of them must never stop home spawning.
  for (const [name, demand] of EXTRA_DEMAND) {
    try {
      requests.push(...demand(state, creeps));
    } catch (err) {
      logError(`spawn demand ${name} ${home}`, err);
    }
  }

  requests.sort((a, b) => b.priority - a.priority);
  return requests;
}

function bodyForRequest(req: SpawnRequest, room: Room, available?: number): Body | null {
  return bodyFor(req.kind, room, {
    ...(req.maxRepeats !== undefined ? { maxRepeats: req.maxRepeats } : {}),
    ...(available !== undefined ? { energy: available } : {}),
  });
}

/** No harvesters, or nobody who can refill the spawn → normal economy can't recover by itself. */
function economyCollapsed(creeps: RoomCreeps | undefined): boolean {
  const harvesters = roleList(creeps, "harvester");
  if (harvesters.length === 0) return true;
  if (roleList(creeps, "hauler").length > 0) return false;
  return !harvesters.some((c) => c.getActiveBodyparts(CARRY) > 0 && c.getActiveBodyparts(WORK) > 0);
}

function describeBody(body: Body): string {
  const counts = new Map<BodyPartConstant, number>();
  for (const p of body) counts.set(p, (counts.get(p) ?? 0) + 1);
  const out: string[] = [];
  for (const [part, n] of counts) out.push(`${n}${part === CLAIM ? "CL" : part[0]?.toUpperCase() ?? "?"}`);
  return out.join("");
}

let nameSeq = 0;
function creepName(role: RoleName): string {
  nameSeq = (nameSeq + 1) % 1000;
  return `${role}_${Game.time.toString(36)}${nameSeq.toString(36)}`;
}

function trySpawn(spawn: StructureSpawn, body: Body, memory: CreepMemory, label: string): ScreepsReturnCode {
  const name = creepName(memory.role);
  const rc = spawn.spawnCreep(body, name, { memory });
  if (rc === OK) {
    const room = spawn.room.name;
    count(room, "sn");
    const cost = bodyCost(body);
    count(room, "sp", cost);
    if (memory.role === "remoteHarvester" || memory.role === "remoteHauler" || memory.role === "reserver") {
      count(room, "rs", cost);
    }
    if (memory.role === "defender") count(room, "dn");
  }
  if (rc === OK && CONFIG.spawn.logSpawns) {
    logInfo(`${spawn.room.name} ${spawn.name}: ${label} ${name} [${describeBody(body)}] ${bodyCost(body)}e`);
  }
  return rc;
}

export function runSpawns(room: Room, creeps: RoomCreeps | undefined): void {
  const state = getRoomState(room);
  if (state.spawns.length === 0) return;

  const requests = buildRequests(state, creeps);
  previews.set(room.name, { tick: Game.time, roles: requests.slice(0, CONFIG.hud.queuePreview).map((r) => r.role) });

  const idle = state.spawns.filter((s) => s.spawning === null);
  count(room.name, "sc", state.spawns.length);
  count(room.name, "sb", state.spawns.length - idle.length);
  if (idle.length === 0) return;

  let energy = room.energyAvailable;

  // Emergency failsafe: bypass the queue when the economy can't feed the spawn. The queue may go
  // ahead only with a creep that restarts the flow: with no haulers, a carry-less static miner
  // (5 WORK + MOVE, 550) would just fill its container while the spawn starves.
  if (economyCollapsed(creeps)) {
    const top = requests[0];
    const topBody = top !== undefined ? bodyForRequest(top, room, top.urgent ? energy : undefined) : null;
    const haulers = roleList(creeps, "hauler").length;
    const topRecovers =
      topBody !== null && bodyCost(topBody) <= energy && (haulers > 0 || topBody.includes(CARRY));
    if (!topRecovers) {
      const body = bodyFor("emergency", room);
      const spawn = idle[0];
      if (body === null || spawn === undefined) return; // < 200 energy: spawn regen will get us there
      const source = pickSource(state, roleList(creeps, "harvester"));
      const memory: CreepMemory = { role: "harvester", home: room.name, working: false };
      if (source !== undefined) memory.sourceId = source.id;
      const rc = trySpawn(spawn, body, memory, "EMERGENCY");
      if (rc === OK) logWarn(`emergency:${room.name}`, `${room.name}: economy collapsed — spawned emergency harvester.`);
      return;
    }
  }

  let bypassed = false;
  for (const spawn of idle) {
    for (let req = requests.shift(); req !== undefined; req = requests.shift()) {
      let body = bodyForRequest(req, room, req.urgent ? energy : undefined);
      if (body === null && !req.urgent) {
        logWarn(
          `spawn:nobody:${room.name}:${req.role}:${req.kind}`,
          `${room.name}: skipping ${req.role} (${req.kind}) - its smallest body doesn't fit ${room.energyCapacityAvailable} energy capacity.`,
        );
        continue;
      }
      if (body === null || bodyCost(body) > energy) {
        if (!bypassed && !waitedTooLong(room.name, req)) {
          count(room.name, "sw");
          return;
        }
        body = bodyForRequest(req, room, energy);
        if (body === null) {
          if (!bypassed) count(room.name, "sw");
          bypassed = true;
          continue;
        }
      }
      const rc = trySpawn(spawn, body, req.memory, req.role);
      if (rc === OK) {
        energy -= bodyCost(body);
        if (!bypassed) waits.delete(room.name);
        break;
      }
      if (rc !== ERR_NAME_EXISTS) return;
    }
  }
}

/** Per room: the top request currently waiting for energy, and since when. Heap only. */
const waits = new Map<string, { key: string; since: number }>();

function waitedTooLong(roomName: string, req: SpawnRequest): boolean {
  const key = `${req.role}:${req.kind}:${req.memory.targetRoom ?? req.memory.sourceId ?? ""}`;
  const w = waits.get(roomName);
  if (w === undefined || w.key !== key) {
    waits.set(roomName, { key, since: Game.time });
    return false;
  }
  return Game.time - w.since >= CONFIG.spawn.maxWaitTicks;
}
