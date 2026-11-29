// Per-subsystem CPU profiler. All state lives in heap (never Memory).
// Usage: profile("subsystem", () => work()). Same name called many times per tick is summed
// (e.g. "role:harvester" aggregates every harvester).

import { CONFIG } from "../config";

interface Stat {
  /** Exponential moving average of CPU per tick. */
  avg: number;
  /** Peak CPU in a single tick since the last report. */
  max: number;
  /** CPU used last time this subsystem ran. */
  last: number;
  /** Calls in the most recent tick it ran. */
  calls: number;
}

const stats = new Map<string, Stat>();
const tickCpu = new Map<string, number>();
const tickCalls = new Map<string, number>();

const total: Stat = { avg: 0, max: 0, last: 0, calls: 1 };
let ticksTracked = 0;
let startOfLoop = 0;

export function startTick(): void {
  tickCpu.clear();
  tickCalls.clear();
  // CPU already spent before our loop (module load after a global reset, engine overhead).
  startOfLoop = Game.cpu.getUsed();
}

export function profile<T>(name: string, fn: () => T): T {
  const start = Game.cpu.getUsed();
  try {
    return fn();
  } finally {
    tickCpu.set(name, (tickCpu.get(name) ?? 0) + (Game.cpu.getUsed() - start));
    tickCalls.set(name, (tickCalls.get(name) ?? 0) + 1);
  }
}

function fold(st: Stat, used: number, alpha: number): void {
  st.avg += alpha * (used - st.avg);
  if (used > st.max) st.max = used;
  st.last = used;
}

export function endTick(): void {
  const alpha = ticksTracked === 0 ? 1 : CONFIG.cpu.emaAlpha;
  ticksTracked++;

  if (startOfLoop > 0) tickCpu.set("(pre-loop)", startOfLoop);

  for (const [name, st] of stats) {
    if (tickCpu.has(name)) continue;
    st.avg *= 1 - alpha; // didn't run this tick → decays toward 0
    st.last = 0;
    if (st.avg < 0.0005) stats.delete(name); // e.g. a room we lost
  }
  for (const [name, used] of tickCpu) {
    const st = stats.get(name);
    if (st === undefined) {
      stats.set(name, { avg: used, max: used, last: used, calls: tickCalls.get(name) ?? 1 });
    } else {
      fold(st, used, alpha);
      st.calls = tickCalls.get(name) ?? 1;
    }
  }

  fold(total, Game.cpu.getUsed(), alpha);
}

export interface CpuSummary {
  last: number;
  avg: number;
  max: number;
}

export function cpuSummary(): CpuSummary {
  return { last: total.last, avg: total.avg, max: total.max };
}

/** Rolling average CPU of one subsystem (e.g. "room:W1N1"), undefined if it hasn't run lately. */
export function subsystemAvg(name: string): number | undefined {
  return stats.get(name)?.avg;
}

/** Most expensive subsystems by rolling average, highest first. */
export function topSubsystems(n: number): Array<[string, number]> {
  const rows: Array<[string, number]> = [];
  for (const [name, st] of stats) rows.push([name, st.avg]);
  rows.sort((a, b) => b[1] - a[1]);
  return rows.slice(0, n);
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

/** Console-friendly profiler table. Resets per-interval peaks. */
export function report(): string {
  const rows = [...stats.entries()].sort((a, b) => b[1].avg - a[1].avg);
  const lines = [
    `CPU t${Game.time} — avg ${total.avg.toFixed(2)} | peak ${total.max.toFixed(2)} | limit ${Game.cpu.limit} | bucket ${Game.cpu.bucket}`,
    `${pad("subsystem", 28)}${pad("avg", 9)}${pad("peak", 9)}${pad("last", 9)}calls`,
  ];
  for (const [name, st] of rows) {
    lines.push(
      `${pad(name, 28)}${pad(st.avg.toFixed(3), 9)}${pad(st.max.toFixed(3), 9)}${pad(st.last.toFixed(3), 9)}${st.calls}`,
    );
    st.max = 0;
  }
  total.max = 0;
  return `<pre>${lines.join("\n")}</pre>`;
}
