// Spawn-request shape and small helpers shared by every source of spawn demand
// (SpawnManager's home economy, IntelManager scouts, RemoteManager, ExpansionManager).
// Kept separate so those managers don't import SpawnManager (and vice versa).

import { CONFIG } from "../config";
import type { BodyKind } from "../utils/bodyBuilder";
import type { RoomCreeps } from "./creepIndex";

export interface SpawnRequest {
  role: RoleName;
  priority: number;
  kind: BodyKind;
  memory: CreepMemory;
  /** Size the body to energy on hand instead of full capacity. */
  urgent?: boolean;
  /** Cap on body pattern repeats (below the preset's own cap). */
  maxRepeats?: number;
}

export function roleList(creeps: RoomCreeps | undefined, role: RoleName): Creep[] {
  return creeps?.byRole.get(role) ?? [];
}

/**
 * A creep still counts toward its role target unless its replacement should already be
 * spawning. `extraLead` adds travel time for creeps that work in another room.
 */
export function countsTowardTarget(c: Creep, extraLead = 0): boolean {
  if (c.spawning || c.ticksToLive === undefined) return true;
  return c.ticksToLive > c.body.length * CREEP_SPAWN_TIME + CONFIG.spawn.prespawnTicks + extraLead;
}

/** First creep of a role gets `first`; each further one gets `rest`, then 5 less per creep. */
export function weight(first: number, rest: number, n: number): number {
  return n === 0 ? first : rest - (n - 1) * 5;
}
