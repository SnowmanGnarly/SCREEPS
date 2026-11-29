// Memory-parse cache ("memhack").
// The engine lazily JSON.parses RawMemory the first time `Memory` is touched each tick.
// On a warm global we already hold last tick's parsed object, so we hand it back to the
// engine and skip the parse. At end of tick the engine serializes RawMemory._parsed as usual.

let cached: Memory | undefined;
let disabled = false;

/**
 * Call at the very start of every tick, before anything reads Memory.
 * Returns true when the parse was skipped (warm path).
 */
export function loadMemory(): boolean {
  if (disabled) {
    void Memory.creeps; // force the normal parse so its cost is measured here
    return false;
  }

  if (cached === undefined) {
    // Cold global: let the engine parse once, then keep a reference to the result.
    void Memory.creeps;
    cached = RawMemory._parsed;
    if (cached === undefined) disabled = true; // engine internals changed — fall back safely
    return false;
  }

  const g = global as unknown as { Memory?: Memory };
  delete g.Memory;
  g.Memory = cached;
  RawMemory._parsed = cached;
  return true;
}
