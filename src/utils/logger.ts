import { CONFIG } from "../config";

// Heap-only state: resets on global reset, which is fine for throttling.
const lastPrinted = new Map<string, number>();
let errorTick = -1;
let errorsThisTick = 0;

function escapeHtml(s: string): string {
  // The Screeps console renders HTML; stack frames like "<anonymous>" would vanish otherwise.
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function shouldPrint(key: string): boolean {
  const last = lastPrinted.get(key);
  if (last !== undefined && Game.time - last < CONFIG.errorThrottleTicks) return false;
  lastPrinted.set(key, Game.time);
  if (lastPrinted.size > 300) {
    for (const [k, t] of lastPrinted) {
      if (Game.time - t >= CONFIG.errorThrottleTicks) lastPrinted.delete(k);
    }
  }
  return true;
}

/** Log a caught error with context. Counts every error, prints each distinct one at most once per throttle window. */
export function logError(context: string, err: unknown): void {
  if (errorTick !== Game.time) {
    errorTick = Game.time;
    errorsThisTick = 0;
  }
  errorsThisTick++;
  const tag = context.replace(/[WE]\d+[NS]\d+/g, "*").slice(0, 40);
  errorsByTag.set(tag, (errorsByTag.get(tag) ?? 0) + 1);
  if (errorsByTag.size > 50) errorsByTag.delete(errorsByTag.keys().next().value as string);

  const message = err instanceof Error ? err.message : String(err);
  if (!shouldPrint(`E|${context}|${message}`)) return;

  const stack = err instanceof Error && err.stack ? `\n${escapeHtml(err.stack)}` : "";
  console.log(
    `<span style="color:#ff6b6b">[ERROR t${Game.time}] ${escapeHtml(context)}: ${escapeHtml(message)}</span>${stack}`,
  );
}

/** Warning printed at most once per throttle window per key. */
export function logWarn(key: string, message: string): void {
  if (!shouldPrint(`W|${key}`)) return;
  console.log(`<span style="color:#ffd166">[WARN t${Game.time}] ${escapeHtml(message)}</span>`);
}

export function logInfo(message: string): void {
  console.log(`[t${Game.time}] ${escapeHtml(message)}`);
}

/** Errors by tag (context with room names stripped) since the last takeErrorCounts(). Heap only. */
const errorsByTag = new Map<string, number>();

/** Hand over (and reset) the per-tag error counts — telemetry closes a window with them. */
export function takeErrorCounts(): Map<string, number> {
  const out = new Map(errorsByTag);
  errorsByTag.clear();
  return out;
}

/** Number of errors caught so far this tick (for the HUD). */
export function errorCount(): number {
  return errorTick === Game.time ? errorsThisTick : 0;
}
