// One pass over Game.creeps per tick, grouped by home room and role.
// Shared by the HUD now and by SpawnManager in Phase 2, so nobody re-scans creeps.

export interface RoomCreeps {
  total: number;
  byRole: Map<RoleName, Creep[]>;
}

let indexTick = -1;
let index = new Map<string, RoomCreeps>();

export function getCreepIndex(): Map<string, RoomCreeps> {
  if (indexTick === Game.time) return index;
  indexTick = Game.time;
  index = new Map();

  for (const name in Game.creeps) {
    const creep = Game.creeps[name];
    if (creep === undefined) continue;
    const home = creep.memory.home ?? creep.room.name;
    let entry = index.get(home);
    if (entry === undefined) {
      entry = { total: 0, byRole: new Map() };
      index.set(home, entry);
    }
    entry.total++;
    const role = creep.memory.role;
    const list = entry.byRole.get(role);
    if (list === undefined) entry.byRole.set(role, [creep]);
    else list.push(creep);
  }
  return index;
}

export function creepsOf(roomName: string): RoomCreeps | undefined {
  return getCreepIndex().get(roomName);
}
