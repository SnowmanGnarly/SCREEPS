// Heap cache: survives between ticks until the VM resets `global`, then self-heals lazily.
// Store expensive-to-compute or static data here — never in Memory.

import { CONFIG } from "../config";
import { logInfo } from "./logger";

export interface RoomStatic {
  sourceIds: Array<Id<Source>>;
  /** Walkable (non-wall) tiles adjacent to each source, keyed by source id. */
  sourceSlots: Record<string, number>;
  controllerId: Id<StructureController> | undefined;
  mineralId: Id<Mineral> | undefined;
  scannedAt: number;
}

interface Heap {
  /** Game.time when this global was created. */
  bornAt: number;
  rooms: Map<string, RoomStatic>;
}

let heap: Heap | undefined;

export function getHeap(): Heap {
  if (heap === undefined) {
    heap = { bornAt: Game.time, rooms: new Map() };
    logInfo("Global reset — heap caches will rebuild on demand.");
  }
  return heap;
}

/** True on the first tick of a fresh global (caches are cold). */
export function isColdTick(): boolean {
  return getHeap().bornAt === Game.time;
}

function walkableAround(terrain: RoomTerrain, x: number, y: number): number {
  let n = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      if (dx === 0 && dy === 0) continue;
      const tx = x + dx;
      const ty = y + dy;
      if (tx < 1 || tx > 48 || ty < 1 || ty > 48) continue;
      if ((terrain.get(tx, ty) & TERRAIN_MASK_WALL) === 0) n++;
    }
  }
  return n;
}

function scanRoom(room: Room): RoomStatic {
  const mineral = room.find(FIND_MINERALS)[0];
  const sources = room.find(FIND_SOURCES);
  const terrain = room.getTerrain();
  const sourceSlots: Record<string, number> = {};
  for (const s of sources) sourceSlots[s.id] = walkableAround(terrain, s.pos.x, s.pos.y);
  return {
    sourceIds: sources.map((s) => s.id),
    sourceSlots,
    controllerId: room.controller?.id,
    mineralId: mineral?.id,
    scannedAt: Game.time,
  };
}

/** Static ids for a visible room, scanned once and cached in heap. */
export function roomStatic(room: Room): RoomStatic {
  const rooms = getHeap().rooms;
  let entry = rooms.get(room.name);
  if (entry === undefined || Game.time - entry.scannedAt >= CONFIG.roomCacheRefreshTicks) {
    entry = scanRoom(room);
    rooms.set(room.name, entry);
  }
  return entry;
}

/** Live Source objects for a visible room, resolved from cached ids. */
export function roomSources(room: Room): Source[] {
  const out: Source[] = [];
  for (const id of roomStatic(room).sourceIds) {
    const s = Game.getObjectById(id);
    if (s !== null) out.push(s);
  }
  return out;
}
