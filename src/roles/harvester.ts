// Harvester. Two modes, chosen every tick from the room's state:
//   mobile — has CARRY and (the room has no haulers, or its source has neither a container nor
//            a source link): harvest → spawn/extensions → towers → upgrade controller.
//   static — parks next to the source and harvests every tick.
//            With a source link (and CARRY): stands on the container if that touches the link,
//            else on a free walkable tile next to both the source and the link; whenever the next
//            harvest wouldn't fit, it hands its load to the link (same tick as the harvest), or to
//            an adjacent container while the link is full. Anything left overflows as before.
//            Without a link: parks on the source container and energy overflows into it. Without
//            a container (or CARRY) it harvests in place and drops.
// Mobile → static happens automatically once the container/link is built and a hauler exists.

import { creepsOf } from "../kernel/creepIndex";
import type { XY } from "../kernel/layout";
import { claimDelivery, freeCapacity, type RoomState } from "../kernel/roomState";
import { roomMatrix, travelTo } from "../utils/movement";
import { deliverToSinks, hasEnergy, stateOf, updateWorking, upgrade } from "./common";

function assignSource(creep: Creep, state: RoomState): Source | undefined {
  const harvesters = creepsOf(creep.memory.home)?.byRole.get("harvester") ?? [];
  let best: Source | undefined;
  let bestCount = Infinity;
  for (const s of state.sources) {
    let n = 0;
    for (const h of harvesters) if (h !== creep && h.memory.sourceId === s.id) n++;
    if (n < bestCount) {
      best = s;
      bestCount = n;
    }
  }
  if (best !== undefined) creep.memory.sourceId = best.id;
  return best;
}

function runMobile(creep: Creep, source: Source): void {
  if (!updateWorking(creep)) {
    if (source.energy > 0 || !hasEnergy(creep)) {
      if (creep.pos.isNearTo(source)) {
        if (source.energy > 0) creep.harvest(source);
      } else {
        travelTo(creep, source, 1);
      }
      return;
    }
    // Source is dry and we carry something: go spend it instead of waiting.
    creep.memory.working = true;
  }
  if (!deliverToSinks(creep)) upgrade(creep);
}

// ---------------------------------------------------------------------------
// Static mining next to a source link
// ---------------------------------------------------------------------------

interface LinkSpots {
  linkId: Id<StructureLink>;
  containerId: string;
  structures: number;
  sites: number;
  /** Standing tiles in preference order. */
  tiles: XY[];
}

/** Per source: tiles from which a harvester reaches both the source and its link. Heap only. */
const linkSpots = new Map<Id<Source>, LinkSpots>();

/**
 * Container tile first (if it touches the link), then walkable tiles next to both the source and
 * the link — those also next to the container ahead of the rest. Rebuilt when structures or
 * construction sites change.
 */
function spotsFor(state: RoomState, source: Source, link: StructureLink, container: StructureContainer | undefined): XY[] {
  const containerId = container?.id ?? "";
  const cached = linkSpots.get(source.id);
  if (
    cached !== undefined &&
    cached.linkId === link.id &&
    cached.containerId === containerId &&
    cached.structures === state.structureCount &&
    cached.sites === state.sites.length
  ) {
    return cached.tiles;
  }

  const tiles: XY[] = [];
  if (container !== undefined && container.pos.isNearTo(link)) tiles.push({ x: container.pos.x, y: container.pos.y });
  const terrain = state.room.getTerrain();
  const matrix = roomMatrix(state.room);
  const others: Array<XY & { score: number }> = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      const x = source.pos.x + dx;
      const y = source.pos.y + dy;
      if ((dx === 0 && dy === 0) || x < 1 || x > 48 || y < 1 || y > 48) continue;
      if (container !== undefined && container.pos.x === x && container.pos.y === y) continue;
      if (Math.max(Math.abs(link.pos.x - x), Math.abs(link.pos.y - y)) !== 1) continue;
      if ((terrain.get(x, y) & TERRAIN_MASK_WALL) !== 0 || matrix.get(x, y) >= 255) continue;
      const touchesContainer = container !== undefined && container.pos.isNearTo(x, y);
      others.push({ x, y, score: touchesContainer ? 0 : 1 });
    }
  }
  others.sort((a, b) => a.score - b.score);
  for (const t of others) tiles.push({ x: t.x, y: t.y });

  linkSpots.set(source.id, {
    linkId: link.id,
    containerId,
    structures: state.structureCount,
    sites: state.sites.length,
    tiles,
  });
  return tiles;
}

/** Best standing tile we hold or can take (no other creep on it); undefined = none usable. */
function pickSpot(creep: Creep, tiles: readonly XY[]): XY | undefined {
  for (const t of tiles) {
    if (creep.pos.x === t.x && creep.pos.y === t.y) return t;
    if (creep.room.lookForAt(LOOK_CREEPS, t.x, t.y).length === 0) return t;
  }
  return undefined;
}

/**
 * Hand the load over once the next harvest wouldn't fit (or the source is dry): to the link if
 * adjacent and not full, else to a container we touch but don't stand on (standing on it, the
 * harvest overflow lands in it anyway). Same tick as the harvest.
 */
function unload(
  creep: Creep,
  state: RoomState,
  source: Source,
  link: StructureLink,
  container: StructureContainer | undefined,
): void {
  const used = creep.store.getUsedCapacity(RESOURCE_ENERGY);
  if (used === 0) return;
  const harvestYield = creep.getActiveBodyparts(WORK) * HARVEST_POWER;
  if (source.energy > 0 && creep.store.getFreeCapacity(RESOURCE_ENERGY) >= harvestYield) return;

  const targets: Array<StructureLink | StructureContainer> = [link];
  if (container !== undefined && !creep.pos.isEqualTo(container.pos)) targets.push(container);
  for (const t of targets) {
    if (!creep.pos.isNearTo(t)) continue;
    const amount = Math.min(used, freeCapacity(state, t));
    if (amount <= 0) continue;
    claimDelivery(state, t.id, amount);
    creep.transfer(t, RESOURCE_ENERGY, amount);
    return;
  }
}

function runStatic(
  creep: Creep,
  state: RoomState,
  source: Source,
  container: StructureContainer | undefined,
  link: StructureLink | undefined,
): void {
  const feedsLink = link !== undefined && creep.getActiveBodyparts(CARRY) > 0;
  const spot = feedsLink ? pickSpot(creep, spotsFor(state, source, link, container)) : undefined;

  if (spot !== undefined) {
    if (creep.pos.x !== spot.x || creep.pos.y !== spot.y) {
      travelTo(creep, new RoomPosition(spot.x, spot.y, creep.room.name), 0);
    }
  } else if (container !== undefined && !creep.pos.isEqualTo(container.pos)) {
    const occupant = container.pos.lookFor(LOOK_CREEPS)[0];
    if (occupant === undefined) travelTo(creep, container, 0);
    else if (!creep.pos.isNearTo(source)) travelTo(creep, source, 1);
  } else if (container === undefined && !creep.pos.isNearTo(source)) {
    travelTo(creep, source, 1);
  }

  if (source.energy > 0 && creep.pos.isNearTo(source)) creep.harvest(source);
  if (feedsLink) unload(creep, state, source, link, container);
}

export function runHarvester(creep: Creep): void {
  const state = stateOf(creep);
  const assigned = creep.memory.sourceId !== undefined ? Game.getObjectById(creep.memory.sourceId) : null;
  const source = assigned ?? assignSource(creep, state);
  if (source === undefined) return;

  const container = state.sourceContainers.get(source.id);
  const link = state.sourceLinks.get(source.id);
  const haulers = creepsOf(creep.memory.home)?.byRole.get("hauler")?.length ?? 0;
  // A source link alone is enough to mine statically (with haulers around): it never goes mobile.
  const mobile =
    creep.getActiveBodyparts(CARRY) > 0 && (haulers === 0 || (container === undefined && link === undefined));

  if (mobile) runMobile(creep, source);
  else runStatic(creep, state, source, container, link);
}
