// RoomVisual HUD (toggle in console with hud()). One panel per owned room, top-left:
//
//   W13S14                    RCL 6 · 10.0%     header: room + RCL progress, thin bar below
//   energy   2300/2300        ▮▮▮▮▮▮▮▮          spawn energy (+ bar)
//   storage  0  low                              storage energy, coloured by the reserve
//   creeps   10  harv 2 · haul 3 · upg 1 …
//   ───────────────────────────────────────
//   ● eco     2/2 containers · 5 sites           one row per system, a status dot each:
//   ● links   src→hub 400 · no ctl link          green ok · yellow attention · red alert
//   ● defense clear · 2 towers 1.7k              grey idle · blue info · purple safe mode
//   ───────────────────────────────────────
//   cpu      5.9 · avg 8.9 / 20 · bucket 10k · room 0.9
//   top      empire 7.6 · hauler 2.0 · W12S14 1.6   (first room only: the list is empire-wide)
//
// Labels are dim, values bright; rows only appear when they have something to say. The panel is
// sized to its content (monospace: CHAR_W tiles per character, values truncated at MAX_W).

import { CONFIG } from "../config";
import type { RoomCreeps } from "../kernel/creepIndex";
import { creepsOf } from "../kernel/creepIndex";
import { type DefenseStatus, defenseStatus } from "../kernel/DefenseManager";
import { type EndgameStatus, endgameStatus } from "../kernel/EndgameManager";
import { type ExpansionStatus, expansionStatus } from "../kernel/ExpansionManager";
import { intelOf, isAvoided } from "../kernel/IntelManager";
import { type LabStatus, labStatus } from "../kernel/LabManager";
import { type LinkStatus, linkStatus } from "../kernel/LinkManager";
import { type MarketStatus, marketStatus } from "../kernel/MarketManager";
import { remotesOf } from "../kernel/RemoteManager";
import { getRoomState, isBootstrap, reserveOk, storageEnergy } from "../kernel/roomState";
import { queuePreview } from "../kernel/SpawnManager";
import { type TerminalStatus, terminalStatus } from "../kernel/TerminalManager";
import { errorCount } from "./logger";
import { cpuSummary, subsystemAvg, topSubsystems } from "./profiler";
import { myUsername } from "./roomName";

const ROLE_ABBR: Record<RoleName, string> = {
  harvester: "harv",
  hauler: "haul",
  upgrader: "upg",
  builder: "bld",
  repairer: "rep",
  defender: "def",
  scout: "sct",
  claimer: "clm",
  reserver: "rsv",
  remoteHarvester: "rHarv",
  remoteHauler: "rHaul",
  pioneer: "pio",
  mineralHarvester: "minr",
};

// ---------------------------------------------------------------------------
// Style
// ---------------------------------------------------------------------------

const C = {
  text: "#e8eaed",
  dim: "#8a96a3",
  faint: "#5c6672",
  good: "#7bd389",
  warn: "#ffd166",
  bad: "#ff6b6b",
  info: "#82aaff",
  safe: "#c792ea",
  idle: "#6b7580",
  panel: "#0d1117",
  border: "#30363d",
  barBg: "#1f252c",
};

const LEFT = 0.4; // panel left edge
const TOP = 0.2; // panel top edge
const PAD = 0.4; // inner padding
const SIZE = 0.5; // body font size
const CHAR_W = SIZE * 0.6; // monospace advance per character
const ROW = 0.68; // row height
const LABEL_W = 3.25; // label column width (incl. status dot; fits "terminal")
const MIN_W = 13;
const MAX_W = 22;

const font = (size = SIZE, bold = false): string => `${bold ? "bold " : ""}${size} monospace`;

type Status = "good" | "warn" | "bad" | "info" | "idle" | "safe";
const STATUS_COLOR: Record<Status, string> = { good: C.good, warn: C.warn, bad: C.bad, info: C.info, idle: C.idle, safe: C.safe };

type Row =
  | { kind: "header"; room: string; right: string; ratio: number | undefined }
  | { kind: "kv"; label: string; value: string; color?: string; status?: Status; bar?: { ratio: number; color: string } }
  | { kind: "divider" };

export function hudEnabled(): boolean {
  return Memory.settings?.hud ?? CONFIG.hud.enabled;
}

function fmt(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${(n / 1e3).toFixed(0)}k`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return `${Math.floor(n)}`;
}

// ---------------------------------------------------------------------------
// Rows (value text + status for each system)
// ---------------------------------------------------------------------------

const THREAT: Record<DefenseStatus["threat"], Status> = { clear: "good", passive: "warn", hostile: "warn", overwhelmed: "bad" };

function defenseRow(d: DefenseStatus): Row {
  const towers = d.towers > 0 ? `${d.towers} tower${d.towers > 1 ? "s" : ""} ${fmt(d.towerEnergy)}` : "no towers";
  let head: string;
  if (d.threat === "clear") head = "clear";
  else if (d.threat === "passive") head = `${d.hostiles} harmless`;
  else head = `${d.threat === "overwhelmed" ? "OVERWHELMED" : "HOSTILE"} ${d.hostiles}${d.healers > 0 ? ` (${d.healers} heal)` : ""}`;
  const parts = [head, towers];
  if (d.defenders !== undefined && d.defenders > 0) parts.push(`${d.defenders} defender${d.defenders > 1 ? "s" : ""}`);
  if (d.action !== "idle") parts.push(`${d.action}${d.target !== undefined ? ` ${d.target}` : ""}`);
  if (d.safeMode !== undefined) parts.push(`SAFE MODE ${fmt(d.safeMode)}`);
  const status: Status = d.safeMode !== undefined ? "safe" : THREAT[d.threat];
  return { kind: "kv", label: "defense", value: parts.join(" · "), status, ...(d.threat !== "clear" ? { color: STATUS_COLOR[status] } : {}) };
}

function endgameRow(s: EndgameStatus): Row {
  const parts: string[] = [];
  let working = false;
  if (s.factory !== undefined) {
    const f = s.factory;
    if (f.product !== undefined) working = true;
    parts.push(`factory ${f.product !== undefined ? `${f.product}${f.cooldown > 0 ? ` cd${f.cooldown}` : ""}` : (f.idle ?? "idle")}`);
  }
  if (s.power !== undefined) {
    const p = s.power;
    if (p.processing) working = true;
    parts.push(`power ${fmt(p.stock)} ${p.processing ? "processing" : (p.idle ?? "idle")}`);
  }
  return { kind: "kv", label: "endgame", value: parts.join(" · ") || "—", status: working ? "good" : "idle" };
}

function remoteRow(home: string): Row | undefined {
  const remotes = remotesOf(home);
  if (remotes.length === 0) return undefined;
  let avoided = false;
  let foreign = false;
  const parts = remotes.map((r) => {
    if (isAvoided(r)) {
      avoided = true;
      return `${r} AVOID ${fmt((intelOf(r)?.avoidUntil ?? Game.time) - Game.time)}t`;
    }
    const res = Game.rooms[r]?.controller?.reservation;
    if (res === undefined) return `${r} ${Game.rooms[r] === undefined ? "?" : "free"}`;
    if (res.username !== myUsername()) {
      foreign = true;
      return `${r} ${res.username}!`;
    }
    return `${r} ${fmt(res.ticksToEnd)}`;
  });
  return { kind: "kv", label: "remote", value: parts.join(" · "), status: foreign ? "bad" : avoided ? "warn" : "good" };
}

function expandRow(s: ExpansionStatus): Row {
  const t = s.target ?? "?";
  let value: string;
  switch (s.phase) {
    case "waiting-gcl":
      value = `${t} waiting GCL (${s.detail ?? ""})`;
      break;
    case "no-parent":
      value = `${t} no parent room (${s.detail ?? ""})`;
      break;
    case "claiming": {
      const claimers = (creepsOf(s.parent ?? "")?.byRole.get("claimer") ?? []).filter((c) => c.memory.targetRoom === t);
      value = `${t} claiming${claimers.length > 0 ? " · claimer en route" : ""}`;
      break;
    }
    case "bootstrapping": {
      const pioneers = (creepsOf(s.parent ?? "")?.byRole.get("pioneer") ?? []).filter((c) => c.memory.targetRoom === t);
      const site = Game.rooms[t]?.find(FIND_MY_CONSTRUCTION_SITES, { filter: (c) => c.structureType === STRUCTURE_SPAWN })[0];
      const spawn = site !== undefined ? ` · spawn ${Math.floor((site.progress / site.progressTotal) * 100)}%` : "";
      value = `${t} bootstrap · pioneers ${pioneers.length}/${CONFIG.expansion.pioneers}${spawn}`;
      break;
    }
    default:
      value = `${t} ${s.phase}`;
  }
  return { kind: "kv", label: "expand", value, status: "info" };
}

function linksRow(s: LinkStatus): Row {
  const parts: string[] = [];
  if (s.last !== undefined) parts.push(s.last);
  if (s.transferred > 0 && s.last === undefined) parts.push(`sent ${s.transferred}`);
  parts.push(s.controllerEnergy !== undefined ? `ctl ${s.controllerEnergy}/${LINK_CAPACITY}` : "no ctl link");
  parts.push(`${s.count} links`);
  return { kind: "kv", label: "links", value: parts.join(" · "), status: s.controllerEnergy === undefined ? "warn" : "good" };
}

function terminalRow(s: TerminalStatus): Row {
  const parts = [`${fmt(s.energy)}e`, s.role];
  if (s.mineral !== undefined) parts.push(`${s.mineral.type} ${fmt(s.mineral.amount)}`);
  if (s.lastSend !== undefined) parts.push(`sent ${fmt(s.lastSend.amount)}→${s.lastSend.to} ${fmt(Game.time - s.lastSend.tick)}t ago`);
  if (s.lastShare !== undefined) {
    parts.push(`shared ${fmt(s.lastShare.amount)} ${s.lastShare.resource}→${s.lastShare.to} ${fmt(Game.time - s.lastShare.tick)}t ago`);
  }
  return { kind: "kv", label: "terminal", value: parts.join(" · "), status: s.role === "receiver" ? "warn" : "good" };
}

function labsRow(s: LabStatus): Row {
  const parts: string[] = [];
  if (s.product !== undefined) {
    parts.push(`${s.product} ${s.reacting}/${Math.max(0, s.labs - 2)} reacting`);
    if (s.inputs.length > 0) parts.push(`in ${s.inputs.map((i) => `${i.resource} ${fmt(i.amount)}`).join(" ")}`);
    if (s.idle !== undefined) parts.push(s.idle);
  } else {
    parts.push(s.idle ?? "idle");
  }
  if (s.combat !== undefined) parts.push(`combat ${s.combat}`);
  return { kind: "kv", label: "labs", value: parts.join(" · "), status: s.combat !== undefined ? "info" : s.product !== undefined ? "good" : "idle" };
}

function marketRow(s: MarketStatus): Row {
  const parts = [`${fmt(s.credits)} cr`, `${s.sales} sale${s.sales === 1 ? "" : "s"}`];
  if (s.last !== undefined) {
    parts.push(`last ${fmt(s.last.amount)} ${s.last.resource} @${s.last.price.toFixed(2)} ${fmt(Game.time - s.last.tick)}t ago`);
  }
  return { kind: "kv", label: "market", value: parts.join(" · "), status: "good" };
}

/** The empire-wide CPU breakdown is shown once: in the first owned room (by name). */
function isPrimaryRoom(room: Room): boolean {
  let first: string | undefined;
  for (const name in Game.rooms) {
    if (Game.rooms[name]?.controller?.my === true && (first === undefined || name < first)) first = name;
  }
  return first === room.name;
}

function buildRows(room: Room, creeps: RoomCreeps | undefined): Row[] {
  const rows: Row[] = [];
  const state = getRoomState(room);
  const ctl = room.controller;

  // Header
  if (ctl !== undefined) {
    if (ctl.level >= 8) {
      rows.push({ kind: "header", room: room.name, right: `RCL 8 · ↓${fmt(ctl.ticksToDowngrade ?? 0)}`, ratio: undefined });
    } else {
      const ratio = ctl.progressTotal > 0 ? ctl.progress / ctl.progressTotal : 0;
      rows.push({ kind: "header", room: room.name, right: `RCL ${ctl.level} · ${(ratio * 100).toFixed(1)}%`, ratio });
    }
  }

  // Economy
  const cap = room.energyCapacityAvailable;
  const spawnRatio = cap > 0 ? room.energyAvailable / cap : 0;
  rows.push({
    kind: "kv",
    label: "energy",
    value: `${room.energyAvailable}/${cap}`,
    bar: { ratio: spawnRatio, color: spawnRatio >= 0.999 ? C.warn : C.info },
  });
  if (state.storage !== undefined) {
    const e = storageEnergy(state);
    const status: Status = e < CONFIG.storage.reserveFloor ? "bad" : e < CONFIG.storage.surplus ? "warn" : "good";
    const note = status === "bad" ? "  low" : status === "warn" ? "  building up" : "";
    rows.push({
      kind: "kv",
      label: "storage",
      value: `${fmt(e)}${note}`,
      color: STATUS_COLOR[status],
      bar: { ratio: Math.min(1, e / (CONFIG.storage.surplus * 2)), color: STATUS_COLOR[status] },
    });
  }
  if (creeps === undefined || creeps.total === 0) {
    rows.push({ kind: "kv", label: "creeps", value: "0", color: C.bad });
  } else {
    const parts: string[] = [];
    for (const [role, list] of creeps.byRole) parts.push(`${ROLE_ABBR[role] ?? role} ${list.length}`);
    rows.push({ kind: "kv", label: "creeps", value: `${creeps.total}  ${parts.join(" · ")}` });
  }

  // Systems
  rows.push({ kind: "divider" });
  const eco = state.storage !== undefined ? "storage" : isBootstrap(state) ? "bootstrap" : "static";
  const lowReserve = !reserveOk(state);
  rows.push({
    kind: "kv",
    label: "eco",
    value: `${eco} · ${state.sourceContainers.size}/${state.sources.length} containers · ${state.sites.length} site${state.sites.length === 1 ? "" : "s"}${lowReserve ? " · reserve low" : ""}`,
    status: lowReserve ? "warn" : "good",
  });
  const remote = remoteRow(room.name);
  if (remote !== undefined) rows.push(remote);
  const expansion = expansionStatus();
  if (
    expansion !== undefined &&
    expansion.phase !== "none" &&
    expansion.phase !== "done" &&
    (expansion.parent === room.name || (expansion.parent === undefined && expansion.target !== room.name))
  ) {
    rows.push(expandRow(expansion));
  }
  const links = linkStatus(room.name);
  if (links !== undefined) rows.push(linksRow(links));
  const terminal = terminalStatus(room.name);
  if (terminal !== undefined) rows.push(terminalRow(terminal));
  const labs = labStatus(room.name);
  if (labs !== undefined) rows.push(labsRow(labs));
  const endgame = endgameStatus(room.name);
  if (endgame !== undefined) rows.push(endgameRow(endgame));
  // Market is empire-wide: shown once, in the room that sold last (or any terminal room).
  const market = marketStatus();
  if (market !== undefined && (market.last?.room ?? (terminal !== undefined ? room.name : "")) === room.name) {
    rows.push(marketRow(market));
  }
  const defense = defenseStatus(room.name);
  if (defense !== undefined) rows.push(defenseRow(defense));
  const queue = queuePreview(room.name);
  if (queue.length > 0) {
    rows.push({ kind: "kv", label: "next", value: queue.map((r) => ROLE_ABBR[r] ?? r).join(" › "), status: "info" });
  }

  // CPU (previous tick's total — this tick isn't finished yet)
  rows.push({ kind: "divider" });
  const cpu = cpuSummary();
  const roomCpu = subsystemAvg(`room:${room.name}`);
  const cpuColor = cpu.avg > Game.cpu.limit ? C.bad : cpu.avg > Game.cpu.limit * 0.8 ? C.warn : C.text;
  rows.push({
    kind: "kv",
    label: "cpu",
    value: `${cpu.last.toFixed(1)} · avg ${cpu.avg.toFixed(1)} / ${Game.cpu.limit} · bucket ${fmt(Game.cpu.bucket)}${roomCpu !== undefined ? ` · room ${roomCpu.toFixed(2)}` : ""}`,
    color: cpuColor,
  });
  if (isPrimaryRoom(room) && CONFIG.hud.topSubsystems > 0) {
    const top = topSubsystems(CONFIG.hud.topSubsystems)
      .map(([name, avg]) => `${name.replace(/^role:/, "").replace(/^room:/, "")} ${avg.toFixed(1)}`)
      .join(" · ");
    if (top !== "") rows.push({ kind: "kv", label: "top", value: top, color: C.dim });
  }
  const errors = errorCount();
  if (errors > 0) rows.push({ kind: "kv", label: "errors", value: `${errors} this tick · see console`, color: C.bad, status: "bad" });
  return rows;
}

// ---------------------------------------------------------------------------
// Drawing
// ---------------------------------------------------------------------------

function rowHeight(r: Row): number {
  if (r.kind === "header") return r.ratio !== undefined ? 1.15 : 0.95;
  if (r.kind === "divider") return 0.3;
  return ROW;
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function drawHud(room: Room, creeps: RoomCreeps | undefined): void {
  const v = room.visual;
  const rows = buildRows(room, creeps);

  // Panel width from the longest row (monospace), clamped.
  let need = MIN_W;
  for (const r of rows) {
    if (r.kind === "kv") need = Math.max(need, LABEL_W + r.value.length * CHAR_W + (r.bar !== undefined ? 3.4 : 0) + 2 * PAD);
    else if (r.kind === "header") need = Math.max(need, (r.room.length * 0.65 + r.right.length * 0.5) * 0.6 + 1.5 + 2 * PAD);
  }
  const width = Math.min(MAX_W, need);
  const inner = width - 2 * PAD;
  let height = 2 * PAD - 0.1;
  for (const r of rows) height += rowHeight(r);

  v.rect(LEFT, TOP, width, height, { fill: C.panel, opacity: 0.78, stroke: C.border, strokeWidth: 0.05 });

  const x0 = LEFT + PAD;
  let y = TOP + PAD;
  for (const r of rows) {
    if (r.kind === "header") {
      v.text(r.room, x0, y + 0.55, { align: "left", font: font(0.7, true), color: C.text, opacity: 1 });
      v.text(r.right, LEFT + width - PAD, y + 0.5, { align: "right", font: font(SIZE), color: C.dim, opacity: 1 });
      if (r.ratio !== undefined) {
        const by = y + 0.82;
        v.rect(x0, by, inner, 0.14, { fill: C.barBg, opacity: 0.9 });
        if (r.ratio > 0) v.rect(x0, by, inner * Math.min(1, r.ratio), 0.14, { fill: C.good, opacity: 0.9 });
      }
    } else if (r.kind === "divider") {
      const ly = y + 0.15;
      v.line(x0, ly, LEFT + width - PAD, ly, { color: C.border, width: 0.04, opacity: 0.9 });
    } else {
      const baseline = y + 0.48;
      let labelX = x0;
      if (r.status !== undefined) {
        v.circle(x0 + 0.13, baseline - 0.15, { radius: 0.11, fill: STATUS_COLOR[r.status], opacity: 1 });
        labelX = x0 + 0.38;
      }
      v.text(r.label, labelX, baseline, { align: "left", font: font(SIZE), color: C.dim, opacity: 1 });
      const valueX = x0 + LABEL_W;
      const barSpace = r.bar !== undefined ? 3.4 : 0;
      const maxChars = Math.floor((LEFT + width - PAD - valueX - barSpace) / CHAR_W);
      v.text(truncate(r.value, maxChars), valueX, baseline, { align: "left", font: font(SIZE), color: r.color ?? C.text, opacity: 1 });
      if (r.bar !== undefined) {
        const bw = 3;
        const bx = LEFT + width - PAD - bw;
        const byTop = baseline - 0.32;
        v.rect(bx, byTop, bw, 0.22, { fill: C.barBg, opacity: 0.9 });
        const ratio = Math.max(0, Math.min(1, r.bar.ratio));
        if (ratio > 0) v.rect(bx, byTop, bw * ratio, 0.22, { fill: r.bar.color, opacity: 0.9 });
      }
    }
    y += rowHeight(r);
  }

  // Defense target marker
  const defense = defenseStatus(room.name);
  if (defense?.targetPos !== undefined) {
    v.circle(defense.targetPos.x, defense.targetPos.y, { radius: 0.65, fill: "transparent", stroke: C.bad, strokeWidth: 0.12, opacity: 0.9 });
  }

  // Spawn progress labels
  for (const spawn of room.find(FIND_MY_SPAWNS)) {
    const s = spawn.spawning;
    if (s === null) continue;
    const role = Game.creeps[s.name]?.memory.role ?? "?";
    const pct = s.needTime > 0 ? ((s.needTime - s.remainingTime) / s.needTime) * 100 : 0;
    v.text(`${ROLE_ABBR[role as RoleName] ?? role} ${pct.toFixed(0)}%`, spawn.pos.x, spawn.pos.y - 1, {
      align: "center",
      font: font(0.5),
      color: C.text,
      backgroundColor: C.panel,
      backgroundPadding: 0.1,
      opacity: 0.85,
    });
  }
}
