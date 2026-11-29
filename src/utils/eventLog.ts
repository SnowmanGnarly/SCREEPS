// Per-tick cache of Room.getEventLog() (the engine parses the room's event JSON on every call).
// Telemetry and DefenseManager both read last tick's events; this keeps it to one parse per room.

const cache = new Map<string, { tick: number; events: EventItem[] }>();

/** Last tick's events for a visible room (empty when the room isn't visible). Heap only. */
export function eventLog(roomName: string): readonly EventItem[] {
  const hit = cache.get(roomName);
  if (hit !== undefined && hit.tick === Game.time) return hit.events;
  const room = Game.rooms[roomName];
  const events = room !== undefined ? room.getEventLog() : [];
  cache.set(roomName, { tick: Game.time, events });
  if (cache.size > 40) for (const [name, c] of cache) if (c.tick !== Game.time) cache.delete(name);
  return events;
}
