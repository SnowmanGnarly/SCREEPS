// Telemetry: per-room counters over fixed windows (CONFIG.telemetry.windowTicks, default 100),
// kept as a rolling history (CONFIG.telemetry.history windows) in RawMemory segment
// CONFIG.telemetry.segment (default 90). Never in Memory: Memory is JSON-parsed every tick, a
// segment only when we ask for it.
//
// Counting (cheap, heap only):
//   - count(room, key, n) from the managers (spawns, hauler idle, reactions, boosts, shares, sales,
//     bars, power);
//   - last tick's room event log (utils/eventLog, one parse per room per tick) for harvest, upgrade,
//     build, repair, tower energy, remote deliveries and creep deaths — owned rooms plus their
//     visible remotes (credited to the home room).
//
// Windows end on multiples of W. Events read on tick T belong to tick T−1, so each tick first
// folds the event log into the current window, then closes it when T % W === 0.
//
// Segment protocol (segments are readable the tick AFTER RawMemory.setActiveSegments):
//   - tick % W === W−1: activate the segment;
//   - tick % W === 0: close the window, append it to the history (read from the segment on the
//     first flush of a global, mirrored in heap afterwards), trim to `history`, write it back and
//     deactivate the segment;
//   - segment not readable on the flush tick (activation lost, first tick after a reset): the
//     window waits in heap and the flush retries next tick — history is never overwritten unread
//     (at most `history` windows wait; older ones are dropped).
//   - records read back are validated; malformed ones are dropped with a warning.
// Global reset: the heap window is lost; the first tick of a new global opens a PARTIAL window
// (p: 1, gr: 1) that still ends on the next multiple of W, and activates the segment at once so
// the history is mirrored (and stats() can show it) before the first flush.

import { CONFIG } from "../config";
import { remotesOf } from "../kernel/RemoteManager";
import { eventLog } from "./eventLog";
import { logError, logWarn, takeErrorCounts } from "./logger";
import { topSubsystems } from "./profiler";

/** Per-room counter keys (short: they are stored ~2k times in the segment). */
export type CounterKey =
  | "hv" // energy harvested from the room's own sources
  | "hr" // energy harvested in its remote rooms
  | "hm" // minerals harvested
  | "up" // energy spent upgrading the controller
  | "bd" // energy spent building
  | "rp" // energy spent repairing (creeps)
  | "tr" // tower energy: repair
  | "ta" // tower energy: attack
  | "th" // tower energy: heal
  | "rd" // remote energy delivered home (remote haulers)
  | "rs" // spawn energy for remote harvesters, haulers and reservers
  | "rt" // ticks on completed loaded return journeys
  | "rn" // completed loaded return journeys timed
  | "sp" // energy spent on spawning
  | "sn" // creeps spawned
  | "sb" // spawn-ticks busy
  | "sc" // spawn-ticks available (spawns × ticks)
  | "sw" // ticks the top spawn request waited for energy
  | "ht" // hauler-ticks
  | "hi" // hauler-ticks idle
  | "hl" // hauler-ticks taking lab / mineral tasks
  | "he" // hauler-ticks taking factory / power-spawn tasks
  | "hx" // ticks with armed hostiles in the room
  | "sm" // ticks under safe mode
  | "dk" // hostile creeps killed in the room
  | "dl" // our creeps killed (died with ticks to live left)
  | "dn" // defenders spawned
  | "rx" // reactions run
  | "bp" // boosted body parts
  | "mo" // minerals shared out (terminal send)
  | "mi" // minerals shared in
  | "ms" // minerals sold on the market
  | "mc" // market credits earned
  | "fb" // bars produced by the factory
  | "pp"; // power processed

type Counters = Partial<Record<CounterKey | "s0" | "s1" | "T0" | "T1", number>>;

/** One closed window as stored in the segment. */
export interface WindowRecord {
  /** First tick of the window. */
  t: number;
  /** Ticks covered. */
  n: number;
  /** Partial window (opened mid-way, after a global reset). */
  p?: 1;
  /** Global resets inside the window. */
  gr?: number;
  /** CPU: average, peak, bucket at the end. */
  cpu: [number, number, number];
  /** Top subsystems (rolling average CPU) at the end of the window. */
  top: Array<[string, number]>;
  /** Errors by tag (room names stripped). */
  err?: Record<string, number>;
  /** Per-room counters. s0/s1 = storage energy at start/end, T0/T1 = terminal energy. */
  r: Record<string, Counters>;
}

interface SegmentData {
  v: 1;
  w: WindowRecord[];
}

interface Window {
  start: number;
  partial: boolean;
  resets: number;
  ticks: number;
  cpuSum: number;
  cpuMax: number;
  rooms: Map<string, Counters>;
}

/** Creep id → room / ownership / ticks to live, as of the previous tick (for death events). */
interface Seen {
  room: string;
  my: boolean;
  ttl: number;
  remoteHaulerHome?: string;
}

let current: Window | undefined;
/** Closed windows not yet written to the segment. */
const pending: WindowRecord[] = [];
/** Mirror of the segment's history (undefined until read in this global). */
let history: WindowRecord[] | undefined;
let lastSeen = new Map<string, Seen>();
let freshGlobal = true;

const W = (): number => CONFIG.telemetry.windowTicks;

function roomCounters(win: Window, room: string): Counters {
  let c = win.rooms.get(room);
  if (c === undefined) {
    // Older saved windows omit rs, so their net remote income can't be calculated.
    c = { rs: 0 };
    win.rooms.set(room, c);
  }
  return c;
}

/** Add `n` to a room's counter in the current window (no-op when telemetry is off). */
export function count(room: string, key: CounterKey, n = 1): void {
  if (current === undefined || n === 0) return;
  const c = roomCounters(current, room);
  c[key] = (c[key] ?? 0) + n;
}

function ownedRooms(): Room[] {
  const out: Room[] = [];
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (room?.controller?.my === true) out.push(room);
  }
  return out;
}

function snapshot(win: Window, startKey: "s0" | "T0" | "s1" | "T1", room: Room): void {
  const c = roomCounters(win, room.name);
  const v = startKey === "s0" || startKey === "s1" ? room.storage : room.terminal;
  if (v !== undefined) c[startKey] = v.store.getUsedCapacity(RESOURCE_ENERGY);
}

function openWindow(partial: boolean): Window {
  const win: Window = { start: Game.time, partial, resets: freshGlobal ? 1 : 0, ticks: 0, cpuSum: 0, cpuMax: 0, rooms: new Map() };
  for (const room of ownedRooms()) {
    snapshot(win, "s0", room);
    snapshot(win, "T0", room);
  }
  return win;
}

function closeWindow(win: Window): WindowRecord {
  for (const room of ownedRooms()) {
    snapshot(win, "s1", room);
    snapshot(win, "T1", room);
  }
  const r: Record<string, Counters> = {};
  for (const [name, c] of win.rooms) {
    if (c.mc !== undefined) c.mc = Math.round(c.mc);
    r[name] = c;
  }
  const rec: WindowRecord = {
    t: win.start,
    n: win.ticks,
    cpu: [round2(win.ticks > 0 ? win.cpuSum / win.ticks : 0), round2(win.cpuMax), Game.cpu.bucket],
    top: topSubsystems(3).map(([name, cpu]): [string, number] => [name, round2(cpu)]),
    r,
  };
  if (win.partial) rec.p = 1;
  if (win.resets > 0) rec.gr = win.resets;
  const errors = takeErrorCounts();
  if (errors.size > 0) rec.err = Object.fromEntries(errors);
  return rec;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------------------
// Event log accounting (last tick's events)
// ---------------------------------------------------------------------------

function foldEvents(win: Window): void {
  for (const room of ownedRooms()) {
    const home = room.name;
    const towers = new Set<string>();
    for (const s of room.find(FIND_MY_STRUCTURES)) if (s.structureType === STRUCTURE_TOWER) towers.add(s.id);
    foldRoom(win, home, home, towers);
    for (const remote of remotesOf(home)) if (Game.rooms[remote] !== undefined) foldRoom(win, remote, home, towers);
  }
}

function foldRoom(win: Window, roomName: string, home: string, towers: ReadonlySet<string>): void {
  const c = roomCounters(win, home);
  const remote = roomName !== home;
  const add = (key: CounterKey, n: number): void => {
    if (n > 0) c[key] = (c[key] ?? 0) + n;
  };
  for (const e of eventLog(roomName)) {
    switch (e.event) {
      case EVENT_HARVEST: {
        const target = Game.getObjectById(e.data.targetId as Id<Source | Mineral>);
        if (target instanceof Mineral) add("hm", e.data.amount);
        else add(remote ? "hr" : "hv", e.data.amount); // sources (a vanished target: still energy)
        break;
      }
      case EVENT_UPGRADE_CONTROLLER:
        add("up", e.data.energySpent);
        break;
      case EVENT_BUILD:
        // @types/screeps omits energySpent on build events; building costs 1 energy per point.
        add("bd", (e.data as { energySpent?: number }).energySpent ?? e.data.amount);
        break;
      case EVENT_REPAIR:
        add(towers.has(e.objectId) ? "tr" : "rp", e.data.energySpent);
        break;
      case EVENT_ATTACK:
        if (towers.has(e.objectId)) add("ta", TOWER_ENERGY_COST);
        break;
      case EVENT_HEAL:
        if (towers.has(e.objectId)) add("th", TOWER_ENERGY_COST);
        break;
      case EVENT_TRANSFER: {
        if (remote || e.data.resourceType !== RESOURCE_ENERGY) break;
        if (lastSeen.get(e.objectId)?.remoteHaulerHome === home) add("rd", e.data.amount);
        break;
      }
      case EVENT_OBJECT_DESTROYED: {
        if (e.data.type !== "creep") break;
        const seen = lastSeen.get(e.objectId);
        if (seen === undefined) break;
        if (!seen.my) add("dk", 1);
        else if (seen.ttl > 1) add("dl", 1); // killed, not old age
        break;
      }
      default:
        break;
    }
  }
}

/** Creeps as of this tick, for next tick's death events (ids are unique and never reused). */
function rememberCreeps(): void {
  const next = new Map<string, Seen>();
  for (const name in Game.creeps) {
    const c = Game.creeps[name];
    if (c === undefined || c.spawning) continue;
    const seen: Seen = { room: c.pos.roomName, my: true, ttl: c.ticksToLive ?? CREEP_LIFE_TIME };
    if (c.memory.role === "remoteHauler") seen.remoteHaulerHome = c.memory.home;
    next.set(c.id, seen);
  }
  for (const room of ownedRooms()) {
    for (const h of room.find(FIND_HOSTILE_CREEPS)) next.set(h.id, { room: room.name, my: false, ttl: h.ticksToLive ?? CREEP_LIFE_TIME });
  }
  lastSeen = next;
}

// ---------------------------------------------------------------------------
// Segment
// ---------------------------------------------------------------------------

function segmentId(): number {
  return CONFIG.telemetry.segment;
}

/** A stored window stats() and flush() can rely on (anything else in the segment is dropped). */
function isWindowRecord(v: unknown): v is WindowRecord {
  if (typeof v !== "object" || v === null) return false;
  const w = v as Partial<Record<keyof WindowRecord, unknown>>;
  return (
    typeof w.t === "number" &&
    Number.isFinite(w.t) &&
    typeof w.n === "number" &&
    Number.isFinite(w.n) &&
    Array.isArray(w.cpu) &&
    w.cpu.length === 3 &&
    w.cpu.every((x) => typeof x === "number" && Number.isFinite(x)) &&
    Array.isArray(w.top) &&
    typeof w.r === "object" &&
    w.r !== null &&
    (w.err === undefined || (typeof w.err === "object" && w.err !== null))
  );
}

function readSegment(): WindowRecord[] | undefined {
  const raw = RawMemory.segments[segmentId()];
  if (raw === undefined) return undefined; // not active this tick
  if (raw === "") return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    logWarn("telemetry:parse", `telemetry: segment ${segmentId()} isn't valid JSON — starting a fresh history`);
    return [];
  }
  const list = typeof data === "object" && data !== null ? (data as { w?: unknown }).w : undefined;
  if (!Array.isArray(list)) {
    logWarn("telemetry:format", `telemetry: segment ${segmentId()} doesn't hold telemetry data — starting a fresh history`);
    return [];
  }
  const valid = list.filter(isWindowRecord);
  if (valid.length < list.length) {
    logWarn("telemetry:records", `telemetry: dropped ${list.length - valid.length} malformed window(s) from segment ${segmentId()}`);
  }
  return valid;
}

const SEGMENT_LIMIT = 100 * 1024;

/** Append pending windows and write the segment (needs the history mirrored or readable). */
function flush(): void {
  if (pending.length === 0) return;
  // The segment is the source of truth (activated one tick early); the heap mirror only stands in
  // when it isn't readable. Neither available: the windows wait in heap and the flush retries.
  const stored = readSegment();
  if (stored !== undefined) history = stored;
  if (history === undefined) {
    // Keep at most a full history waiting, so a segment that never becomes readable can't grow heap.
    const cap = CONFIG.telemetry.history;
    if (pending.length > cap) pending.splice(0, pending.length - cap);
    RawMemory.setActiveSegments([segmentId()]);
    return;
  }
  history.push(...pending.splice(0));
  if (history.length > CONFIG.telemetry.history) history.splice(0, history.length - CONFIG.telemetry.history);
  let text = JSON.stringify({ v: 1, w: history } satisfies SegmentData);
  while (text.length > SEGMENT_LIMIT && history.length > 1) {
    history.shift();
    text = JSON.stringify({ v: 1, w: history } satisfies SegmentData);
  }
  RawMemory.segments[segmentId()] = text;
  segmentBytes = text.length;
  RawMemory.setActiveSegments([]);
}

let segmentBytes = 0;

// ---------------------------------------------------------------------------
// Tick hooks (main.ts)
// ---------------------------------------------------------------------------

/** Start of tick: fold last tick's events, close the window on a boundary, flush. */
export function telemetryStartTick(): void {
  if (!CONFIG.telemetry.enabled) {
    current = undefined;
    return;
  }
  const w = W();
  if (current === undefined) {
    // First tick of this global (or telemetry just enabled): a partial window unless aligned.
    current = openWindow(Game.time % w !== 0);
    RawMemory.setActiveSegments([segmentId()]); // mirror the history next tick
  } else {
    // A bug in event folding must not stop windows from closing and flushing.
    try {
      foldEvents(current);
    } catch (err) {
      logError("telemetry:events", err);
    }
    if (Game.time % w === 0) {
      // Open the next window first: if closing throws, that window is lost but the next one runs.
      const closing = current;
      current = openWindow(false);
      pending.push(closeWindow(closing));
    }
  }
  freshGlobal = false;

  if (pending.length > 0) {
    flush();
  } else if (Game.time % w === w - 1) {
    RawMemory.setActiveSegments([segmentId()]); // readable on the flush tick
  } else if (history === undefined) {
    // After a global reset: mirror the history as soon as it is readable (stats() shows it),
    // then stop loading the segment until the next flush.
    const read = readSegment();
    if (read !== undefined) {
      history = read;
      RawMemory.setActiveSegments([]);
    }
  }
}

/** End of tick: CPU, per-tick room flags, creeps for next tick's death events. */
export function telemetryEndTick(cpuUsed: number): void {
  const win = current;
  if (win === undefined) return;
  win.ticks++;
  win.cpuSum += cpuUsed;
  if (cpuUsed > win.cpuMax) win.cpuMax = cpuUsed;
  for (const room of ownedRooms()) {
    if (room.controller?.safeMode !== undefined) count(room.name, "sm");
  }
  rememberCreeps();
}

/** Mark a tick with armed hostiles (DefenseManager calls it once per room per tick). */
export function noteHostileTick(room: string): void {
  count(room, "hx");
}

// ---------------------------------------------------------------------------
// Console: stats()
// ---------------------------------------------------------------------------

function k(n: number | undefined): string {
  const v = n ?? 0;
  if (Math.abs(v) >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (Math.abs(v) >= 10_000) return `${Math.round(v / 1000)}k`;
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return `${Math.round(v)}`;
}

function perTick(v: number | undefined, ticks: number): string {
  return ticks > 0 ? ((v ?? 0) / ticks).toFixed(1) : "0";
}

function pct(a: number | undefined, b: number | undefined): string {
  return (b ?? 0) > 0 ? `${Math.round(((a ?? 0) / (b ?? 1)) * 100)}%` : "–";
}

/** Text summary of the last `windows` closed windows (+ the open one), one block per room. */
export function statsReport(roomFilter?: string, windows = 3): string {
  if (!CONFIG.telemetry.enabled) return "Telemetry is off (CONFIG.telemetry.enabled).";
  const list = [...(history ?? []), ...pending].slice(-Math.max(1, windows));
  if (current !== undefined && current.ticks > 0) list.push(closePreview(current));
  if (list.length === 0) {
    if (history === undefined) RawMemory.setActiveSegments([segmentId()]);
    return `No telemetry yet${history === undefined ? ` (segment ${segmentId()} loads next tick — run stats() again)` : ""}.`;
  }
  const ticks = list.reduce((n, w) => n + w.n, 0);
  const sum = new Map<string, Counters>();
  const first = new Map<string, Counters>();
  const last = new Map<string, Counters>();
  const remoteNet = new Map<string, { ticks: number; delivered: number; spawn: number }>();
  for (const w of list) {
    for (const [room, c] of Object.entries(w.r)) {
      if (roomFilter !== undefined && room !== roomFilter) continue;
      const acc = sum.get(room) ?? {};
      for (const [key, v] of Object.entries(c)) if (!/^[sT][01]$/.test(key)) acc[key as CounterKey] = (acc[key as CounterKey] ?? 0) + (v ?? 0);
      sum.set(room, acc);
      if (c.rs !== undefined) {
        const net = remoteNet.get(room) ?? { ticks: 0, delivered: 0, spawn: 0 };
        net.ticks += w.n;
        net.delivered += c.rd ?? 0;
        net.spawn += c.rs;
        remoteNet.set(room, net);
      }
      if (!first.has(room)) first.set(room, c);
      last.set(room, c);
    }
  }
  const lines: string[] = [];
  const from = list[0]?.t ?? Game.time;
  lines.push(`telemetry: ${list.length} window(s), t${from}–t${from + ticks - 1} (${ticks} ticks)${list.some((w) => w.p === 1) ? " · includes a partial window (global reset)" : ""}`);
  for (const [room, c] of sum) {
    const net = remoteNet.get(room);
    const netRate = net !== undefined && (net.delivered > 0 || net.spawn > 0)
      ? " | remote net after spawns " + perTick(net.delivered - net.spawn, net.ticks) + "/t"
      : "";
    const returnTime = c.rn !== undefined && c.rn > 0
      ? " | loaded return " + perTick(c.rt, c.rn) + "t (" + c.rn + " trips)"
      : "";
    const s0 = first.get(room)?.s0;
    const s1 = last.get(room)?.s1 ?? last.get(room)?.s0;
    const t0 = first.get(room)?.T0;
    const t1 = last.get(room)?.T1 ?? last.get(room)?.T0;
    const store = s0 !== undefined || s1 !== undefined ? `storage ${k(s0)}→${k(s1)}` : "no storage";
    const term = t0 !== undefined || t1 !== undefined ? ` · terminal ${k(t0)}→${k(t1)}` : "";
    lines.push(
      `${room}  harvest ${perTick(c.hv, ticks)}/t (remote ${perTick(c.hr, ticks)}, mineral ${perTick(c.hm, ticks)}) · upgrade ${perTick(c.up, ticks)}/t · build ${perTick(c.bd, ticks)}/t · repair ${perTick(c.rp, ticks)}/t · towers r${perTick(c.tr, ticks)} a${perTick(c.ta, ticks)} h${perTick(c.th, ticks)}`,
    );
    lines.push(
      `        ${store}${term} · spawn busy ${pct(c.sb, c.sc)}, waited ${c.sw ?? 0}t, ${c.sn ?? 0} spawned (${k(c.sp)}e) · haulers idle ${pct(c.hi, c.ht)} (labs ${pct(c.hl, c.ht)}, endgame ${pct(c.he, c.ht)}) · remote in ${perTick(c.rd, ticks)}/t${netRate}${returnTime}`,
    );
    lines.push(
      `        hostile ${c.hx ?? 0}t · safe mode ${c.sm ?? 0}t · kills ${c.dk ?? 0} · lost ${c.dl ?? 0} · defenders ${c.dn ?? 0} · reactions ${c.rx ?? 0} · boosts ${c.bp ?? 0}p · shared +${k(c.mi)}/−${k(c.mo)} · sold ${k(c.ms)} (${k(c.mc)} cr) · bars ${k(c.fb)} · power ${c.pp ?? 0}`,
    );
  }
  const cpuAvg = ticks > 0 ? list.reduce((n, w) => n + w.cpu[0] * w.n, 0) / ticks : 0;
  const cpuMax = Math.max(...list.map((w) => w.cpu[1]));
  const lastW = list[list.length - 1];
  const lastTop = [...list].reverse().find((w) => w.top.length > 0)?.top ?? topSubsystems(3).map(([n, v]): [string, number] => [n, round2(v)]);
  const top = lastTop.map(([n, v]) => `${n} ${v}`).join(", ");
  const errs = new Map<string, number>();
  for (const w of list) for (const [tag, n] of Object.entries(w.err ?? {})) errs.set(tag, (errs.get(tag) ?? 0) + n);
  const errText = errs.size === 0 ? "0" : [...errs].map(([t, n]) => `${t}×${n}`).join(", ");
  const resets = list.reduce((n, w) => n + (w.gr ?? 0), 0);
  lines.push(`cpu ${cpuAvg.toFixed(2)} avg / ${cpuMax.toFixed(2)} peak (${top}) · bucket ${lastW?.cpu[2] ?? Game.cpu.bucket} · errors ${errText} · resets ${resets}${segmentBytes > 0 ? ` · segment ${segmentId()} ${k(segmentBytes)}B` : ""}`);
  return `<pre>${lines.join("\n")}</pre>`;
}

/** The open window as a record (for stats() only; nothing is reset). */
function closePreview(win: Window): WindowRecord {
  const r: Record<string, Counters> = {};
  for (const [name, c] of win.rooms) r[name] = { ...c };
  for (const room of ownedRooms()) {
    const c = (r[room.name] ??= {});
    if (room.storage !== undefined) c.s1 = room.storage.store.getUsedCapacity(RESOURCE_ENERGY);
    if (room.terminal !== undefined) c.T1 = room.terminal.store.getUsedCapacity(RESOURCE_ENERGY);
  }
  const rec: WindowRecord = { t: win.start, n: win.ticks, cpu: [win.ticks > 0 ? win.cpuSum / win.ticks : 0, win.cpuMax, Game.cpu.bucket], top: [], r };
  if (win.partial) rec.p = 1;
  if (win.resets > 0) rec.gr = win.resets;
  return rec;
}
