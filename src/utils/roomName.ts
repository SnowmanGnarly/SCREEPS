// Room-name parsing and identity helpers.

const ROOM_RE = /^([WE])(\d+)([NS])(\d+)$/;

interface Coords {
  /** Numeric part after W/E. */
  x: number;
  /** Numeric part after N/S. */
  y: number;
}

function parse(name: string): Coords | undefined {
  const m = ROOM_RE.exec(name);
  if (m === null) return undefined; // e.g. "sim"
  return { x: Number(m[2]), y: Number(m[4]) };
}

export function isValidRoomName(name: string): boolean {
  return ROOM_RE.test(name);
}

/**
 * World coordinates of a room: x grows east, y grows south, and the zero lines sit between
 * W0/E0 and N0/S0 (W0 → x = -1, E0 → x = 0, N0 → y = -1, S0 → y = 0). Linear room distance
 * (Game.map.getRoomLinearDistance, non-continuous) is the Chebyshev distance in this space.
 */
export interface WorldXY {
  x: number;
  y: number;
}

export function roomToWorld(name: string): WorldXY | undefined {
  const m = ROOM_RE.exec(name);
  if (m === null) return undefined;
  const h = Number(m[2]);
  const v = Number(m[4]);
  return { x: m[1] === "W" ? -h - 1 : h, y: m[3] === "N" ? -v - 1 : v };
}

/** Inverse of roomToWorld. */
export function worldToRoom(x: number, y: number): string {
  const h = x < 0 ? `W${-x - 1}` : `E${x}`;
  const v = y < 0 ? `N${-y - 1}` : `S${y}`;
  return h + v;
}

/** Highway rooms (no controller, no sources). */
export function isHighway(name: string): boolean {
  const c = parse(name);
  return c !== undefined && (c.x % 10 === 0 || c.y % 10 === 0);
}

/** Source-keeper rooms and sector centres (x and y mod 10 both in 4..6): no controller. */
export function isSourceKeeperRoom(name: string): boolean {
  const c = parse(name);
  if (c === undefined) return false;
  const fx = c.x % 10;
  const fy = c.y % 10;
  return fx >= 4 && fx <= 6 && fy >= 4 && fy <= 6;
}

/** Rooms that can have a controller we could reserve or claim. */
export function isControllerRoom(name: string): boolean {
  return !isHighway(name) && !isSourceKeeperRoom(name);
}

let username: string | undefined;

/** Our player name, cached in heap (read from any spawn or owned controller). */
export function myUsername(): string | undefined {
  if (username !== undefined) return username;
  for (const name in Game.spawns) {
    username = Game.spawns[name]?.owner.username;
    if (username !== undefined) return username;
  }
  for (const name in Game.rooms) {
    const ctl = Game.rooms[name]?.controller;
    if (ctl?.my === true && ctl.owner !== undefined) {
      username = ctl.owner.username;
      return username;
    }
  }
  return undefined;
}
