// Minerals + terminal (RCL 6+): extractor/terminal placement, mineral harvester demand, and
// empire-level terminal energy balancing. The exported signatures are the contract the Lead's
// wiring depends on (EmpireManager "terminal" step, ConstructionManager provider, SpawnManager
// demand, HUD) — keep them.
//
// Hauler logistics for terminal energy live in roles/common.ts + roles/hauler.ts: haulers stock
// a terminal to CONFIG.terminal.energyTarget while storage is healthy and move any excess (e.g.
// energy received from another room) out again. This module only decides who sends to whom.
//
// Mineral sharing (Phase 7, CONFIG.terminal.shareMinerals), same run, after energy balancing:
//   recipient — owned RCL 6+ room with a terminal and 3+ labs holding less than mineralShareTarget
//               of a base mineral (terminal + storage + labs + hauler stores), never its own
//               mineral type;
//   donor     — owned room whose terminal is free this tick and whose terminal + storage hold more
//               than mineralShareAbove of it, with the batch already in the terminal (LabManager's
//               "share" task stages it from storage, see mineralShareStaging) and the send's energy
//               cost on top of market.minTerminalEnergy.
// A send is min(shareBatchMax, donor surplus, donor terminal, recipient free) and never takes the
// recipient past mineralShareAbove, so it can't become a donor of what it received (config
// invariant shareBatchMax ≤ mineralShareAbove − mineralShareTarget, enforced here per send); a
// heap log also refuses any send straight back. MarketManager holds mineralShareNeed back.
//
// Rooms may hold a terminal/extractor from an older bot in arbitrary positions: everything here
// reads what exists (RoomState / PlacementCtx.missing) and never assumes our own layout.
// All state is heap-only (statuses, share caches); nothing is written to Memory.

import { CONFIG } from "../config";
import { count } from "../utils/telemetry";
import { isDangerous } from "../utils/combat";
import { logError, logInfo, logWarn } from "../utils/logger";
import { creepsOf, type RoomCreeps } from "./creepIndex";
import { isHubSlot, type Placement, type PlacementCtx, type XY } from "./layout";
import { getRoomState, type RoomState, storageEnergy } from "./roomState";
import { countsTowardTarget, roleList, type SpawnRequest } from "./spawnTypes";

export interface TerminalStatus {
  tick: number;
  /** Energy in the terminal. */
  energy: number;
  /** The room's mineral held in terminal + storage. */
  mineral?: { type: MineralConstant; amount: number };
  /** This room's balancing role as of the last run. */
  role: "donor" | "receiver" | "idle";
  /** Most recent send from this room. */
  lastSend?: { to: string; amount: number; tick: number };
  /** Most recent mineral-sharing send from this room. */
  lastShare?: { to: string; resource: string; amount: number; tick: number };
}

/** Sends smaller than this aren't worth the cooldown (also the receiver's minimum free space). */
const MIN_SEND = CONFIG.terminal.minSend;

/** Per-room status from the last balancing run. Heap only. */
const statuses = new Map<string, TerminalStatus>();

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Amount of `type` held in the room's terminal + storage. */
export function storedResource(state: RoomState, type: ResourceConstant): number {
  return (state.terminal?.store.getUsedCapacity(type) ?? 0) + (state.storage?.store.getUsedCapacity(type) ?? 0);
}

// ---------------------------------------------------------------------------
// Mineral sharing: recipients (per-tick heap cache)
// ---------------------------------------------------------------------------

/** Base minerals shared between owned rooms. */
const BASE_MINERALS: readonly MineralConstant[] = ["U", "H", "O", "K", "L", "Z", "X"];
/** Recipients: owned rooms at this RCL with a terminal and at least SHARE_MIN_LABS labs. */
const SHARE_MIN_RCL = 6;
const SHARE_MIN_LABS = 3;
/** Share staging loads smaller than this aren't worth a trip (unless the terminal can't send yet). */
const SHARE_MIN_STAGE = 500;
/** A share send is never answered by one in the opposite direction within this many ticks. */
const SHARE_BACK_TICKS = 5_000;

interface ShareRecipient {
  room: string;
  terminal: StructureTerminal;
  /** Terminal + storage + labs + home haulers' stores; raised in place by this tick's sends. */
  stock: number;
}

/** Per tick: base mineral → owned lab rooms below mineralShareTarget of it. Heap only. */
let shareCache: { tick: number; byResource: Map<string, ShareRecipient[]> } | undefined;
/** `${from}>${to}|${resource}` → tick of the last share send. Heap only. */
const shareLog = new Map<string, number>();

/** What a recipient room holds of `res`, including labs and loads its haulers are carrying. */
function shareStock(state: RoomState, res: MineralConstant): number {
  let n = storedResource(state, res);
  for (const lab of state.labs) if (lab.mineralType === res) n += lab.store.getUsedCapacity(res);
  for (const h of creepsOf(state.room.name)?.byRole.get("hauler") ?? []) {
    if (h.room.name === state.room.name) n += h.store.getUsedCapacity(res);
  }
  return n;
}

function shareRecipients(): Map<string, ShareRecipient[]> {
  if (shareCache !== undefined && shareCache.tick === Game.time) return shareCache.byResource;
  const cfg = CONFIG.terminal;
  const byResource = new Map<string, ShareRecipient[]>();
  if (cfg.shareMinerals) {
    for (const name in Game.rooms) {
      const room = Game.rooms[name];
      if (room === undefined || room.controller?.my !== true) continue;
      try {
        const state = getRoomState(room);
        const terminal = state.terminal;
        if (terminal === undefined || state.rcl < SHARE_MIN_RCL || state.labs.length < SHARE_MIN_LABS) continue;
        const own = state.mineral?.mineralType;
        for (const res of BASE_MINERALS) {
          if (res === own) continue; // never ship a room its own mineral
          const stock = shareStock(state, res);
          if (stock >= cfg.mineralShareTarget) continue;
          const list = byResource.get(res);
          if (list === undefined) byResource.set(res, [{ room: name, terminal, stock }]);
          else list.push({ room: name, terminal, stock });
        }
      } catch (err) {
        logError(`mineral share ${name}`, err);
      }
    }
  }
  shareCache = { tick: Game.time, byResource };
  return byResource;
}

/**
 * Phase 7 mineral sharing: how much of `resource` the owned lab rooms other than `roomName` are
 * still short of, up to CONFIG.terminal.mineralShareTarget each (0 for non-base minerals or with
 * sharing off). Recipients are cached per tick. MarketManager holds this back before selling.
 */
export function mineralShareNeed(roomName: string, resource: ResourceConstant): number {
  const list = shareRecipients().get(resource);
  if (list === undefined) return 0;
  const target = CONFIG.terminal.mineralShareTarget;
  let need = 0;
  for (const r of list) if (r.room !== roomName) need += Math.max(0, target - r.stock);
  return need;
}

/**
 * LabManager's "share" staging (storage → terminal): base minerals this room is a donor of —
 * terminal + storage above mineralShareAbove by at least shareBatchMin — that another owned room
 * still needs, and how much to move so the terminal holds one batch (min(shareBatchMax, surplus)).
 */
export function mineralShareStaging(state: RoomState): Array<{ resource: MineralConstant; amount: number }> {
  const cfg = CONFIG.terminal;
  const { terminal, storage } = state;
  const out: Array<{ resource: MineralConstant; amount: number }> = [];
  if (!cfg.shareMinerals || terminal === undefined || storage === undefined || !storage.my) return out;
  for (const res of BASE_MINERALS) {
    const inStorage = storage.store.getUsedCapacity(res);
    if (inStorage <= 0) continue;
    const recipients = shareRecipients().get(res);
    if (recipients === undefined) continue;
    const batch = shareBatch(state, res);
    const from = state.room.name;
    if (!recipients.some((r) => r.room !== from && Math.min(batch.target, cfg.mineralShareAbove) - r.stock >= batch.min)) continue;
    const inTerminal = terminal.store.getUsedCapacity(res);
    const amount = Math.min(Math.min(batch.max, batch.surplus) - inTerminal, inStorage);
    if (amount > 0 && (amount >= SHARE_MIN_STAGE || inTerminal < batch.min)) out.push({ resource: res, amount });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Construction provider
// ---------------------------------------------------------------------------

function hasExtractorAt(ctx: PlacementCtx, pos: RoomPosition): boolean {
  if (pos.lookFor(LOOK_STRUCTURES).some((s) => s.structureType === STRUCTURE_EXTRACTOR)) return true;
  return ctx.state.sites.some((s) => s.structureType === STRUCTURE_EXTRACTOR && s.pos.isEqualTo(pos));
}

/** Not directly next to one of our spawns (keeps spawn exits open in old-bot layouts). */
function clearOfSpawns(ctx: PlacementCtx, x: number, y: number): boolean {
  return !ctx.state.spawns.some((s) => Math.max(Math.abs(s.pos.x - x), Math.abs(s.pos.y - y)) <= 1);
}

/** ConstructionManager provider: extractor + terminal sites. Claim every returned tile. */
export function planMineralSites(ctx: PlacementCtx): Placement[] {
  if (ctx.rcl < CONFIG.minerals.fromRcl) return [];
  const { state } = ctx;
  const out: Placement[] = [];

  // Extractor: always on top of the mineral itself.
  const mineral = state.mineral;
  if (mineral !== undefined && ctx.missing(STRUCTURE_EXTRACTOR) > 0 && !hasExtractorAt(ctx, mineral.pos)) {
    const xy: XY = { x: mineral.pos.x, y: mineral.pos.y };
    out.push({ xy, type: STRUCTURE_EXTRACTOR });
    ctx.claim(xy);
  }

  // Terminal: next to the storage (hub parity first), else within 2, else the next hub slot.
  const storage = state.storage;
  if (storage !== undefined && ctx.missing(STRUCTURE_TERMINAL) > 0) {
    const xy =
      ctx.freeTileNear(storage.pos, 1, (x, y) => isHubSlot(ctx.spawn, x, y) && clearOfSpawns(ctx, x, y)) ??
      ctx.freeTileNear(storage.pos, 2, (x, y) => clearOfSpawns(ctx, x, y)) ??
      ctx.freeHubSlots(1)[0];
    if (xy !== undefined) {
      out.push({ xy, type: STRUCTURE_TERMINAL });
      ctx.claim(xy);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Spawn demand
// ---------------------------------------------------------------------------

/** SpawnManager demand: the room's mineral harvester. */
export function mineralRequests(state: RoomState, creeps: RoomCreeps | undefined): SpawnRequest[] {
  const cfg = CONFIG.minerals;
  if (state.rcl < cfg.fromRcl) return [];
  const mineral = state.mineral;
  if (state.extractor === undefined || mineral === undefined || mineral.mineralAmount <= 0) return [];
  // Minerals are a luxury: no new (or replacement) miner while storage energy is low. A miner
  // already alive finishes its life.
  if (storageEnergy(state) < cfg.minStorageEnergy) return [];
  // Mineral reserve: stop mining once enough is banked. While market selling is on, keep mining
  // up to reserve + miningHeadroom so MarketManager has batches above the reserve to sell.
  const cap = cfg.reserve + (CONFIG.market.enabled ? CONFIG.market.miningHeadroom : 0);
  if (storedResource(state, mineral.mineralType) >= cap) return [];
  const terminalFree = state.terminal?.store.getFreeCapacity() ?? 0;
  const storageFree = state.storage?.store.getFreeCapacity() ?? 0;
  if (terminalFree < cfg.minFreeSpace && storageFree < cfg.minFreeSpace) return [];
  if (state.hostiles.some(isDangerous)) return [];
  if (roleList(creeps, "mineralHarvester").some((c) => countsTowardTarget(c, 0))) return [];

  const home = state.room.name;
  return [
    {
      role: "mineralHarvester",
      kind: "mineralHarvester",
      priority: 25,
      memory: { role: "mineralHarvester", home, working: false },
    },
  ];
}

// ---------------------------------------------------------------------------
// Energy balancing
// ---------------------------------------------------------------------------

interface Candidate {
  room: string;
  terminal: StructureTerminal;
  storage: number;
  status: TerminalStatus;
}

function mineralStatus(state: RoomState): TerminalStatus["mineral"] {
  const mineral = state.mineral;
  if (mineral === undefined) return undefined;
  return { type: mineral.mineralType, amount: storedResource(state, mineral.mineralType) };
}

/** Classify one owned room; returns undefined (and drops its status) when it has no terminal. */
function classify(room: Room): Candidate | undefined {
  const cfg = CONFIG.terminal;
  const state = getRoomState(room);
  const terminal = state.terminal;
  if (terminal === undefined) {
    statuses.delete(room.name);
    return undefined;
  }
  const storage = storageEnergy(state);
  let role: TerminalStatus["role"] = "idle";
  if (state.storage !== undefined && storage > cfg.donorAbove) {
    if (terminal.cooldown === 0 && !state.terminalUsed) role = "donor";
  } else if (
    // Energy already received but not yet hauled into storage counts, so we don't overshoot.
    // Without a storage that's just the terminal's own energy, so it can't fill up to 300k.
    storage + terminal.store.getUsedCapacity(RESOURCE_ENERGY) < cfg.receiverBelow &&
    terminal.store.getFreeCapacity() >= MIN_SEND
  ) {
    role = "receiver";
  }

  const status: TerminalStatus = {
    tick: Game.time,
    energy: terminal.store.getUsedCapacity(RESOURCE_ENERGY),
    role,
  };
  const mineral = mineralStatus(state);
  if (mineral !== undefined) status.mineral = mineral;
  const prevStatus = statuses.get(room.name);
  if (prevStatus?.lastSend !== undefined) status.lastSend = prevStatus.lastSend;
  if (prevStatus?.lastShare !== undefined) status.lastShare = prevStatus.lastShare;
  statuses.set(room.name, status);
  return { room: room.name, terminal, storage, status };
}

/**
 * Largest amount (≤ `wanted`) the donor can send including the transaction cost, which is paid
 * in energy from the same terminal. Cost is linear in amount (rounded up), so scale and nudge down.
 */
function affordable(wanted: number, available: number, from: string, to: string): number {
  if (wanted <= 0 || available <= 0) return 0;
  const cost = Game.market.calcTransactionCost(wanted, from, to);
  if (wanted + cost <= available) return wanted;
  let amount = Math.floor((available * wanted) / (wanted + cost));
  for (let i = 0; i < 5 && amount > 0 && amount + Game.market.calcTransactionCost(amount, from, to) > available; i++) {
    amount--;
  }
  return amount + Game.market.calcTransactionCost(amount, from, to) <= available ? amount : 0;
}

/**
 * Try one donor → receiver send: "sent", "skip" (too little to be worth it — a receiver that is
 * closer or has more room may still work) or "failed" (the terminal refused; don't retry this run).
 */
function trySend(donor: Candidate, receiver: Candidate, incoming: Map<string, number>): "sent" | "skip" | "failed" {
  const wanted = Math.min(CONFIG.terminal.sendAmount, receiver.terminal.store.getFreeCapacity());
  const available = donor.terminal.store.getUsedCapacity(RESOURCE_ENERGY);
  const amount = affordable(wanted, available, donor.room, receiver.room);
  if (amount < MIN_SEND) return "skip";

  const result = donor.terminal.send(RESOURCE_ENERGY, amount, receiver.room, "balance");
  if (result !== OK) {
    logWarn(`terminal:send:${donor.room}:${result}`, `terminal ${donor.room} → ${receiver.room} send ${amount}e failed (${result})`);
    return "failed";
  }
  // One terminal action per tick: MarketManager / LabManager must not reuse this terminal now.
  getRoomState(donor.terminal.room).terminalUsed = true;
  // Arrives at the end of the tick: mineral sharing must not count that space as free.
  incoming.set(receiver.room, (incoming.get(receiver.room) ?? 0) + amount);
  donor.status.lastSend = { to: receiver.room, amount, tick: Game.time };
  logInfo(`terminal: ${donor.room} → ${receiver.room} ${amount} energy (storage ${donor.storage} → ${receiver.storage})`);
  return "sent";
}

/** Empire-level step (profiled as "terminal"). */
export function runTerminals(): void {
  if (Game.time % CONFIG.terminal.intervalTicks !== 0) return;

  const donors: Candidate[] = [];
  const receivers: Candidate[] = [];
  for (const name in Game.rooms) {
    const room = Game.rooms[name];
    if (room === undefined || room.controller?.my !== true) continue;
    try {
      const c = classify(room);
      if (c?.status.role === "donor") donors.push(c);
      else if (c?.status.role === "receiver") receivers.push(c);
    } catch (err) {
      logError(`terminal ${name}`, err);
    }
  }

  // Statuses not refreshed this run belong to rooms we lost (or that lost their terminal).
  for (const [name, s] of statuses) if (s.tick !== Game.time) statuses.delete(name);

  /** Room → amount sent to its terminal this run (arrives at the end of the tick). */
  const incoming = new Map<string, number>();
  if (donors.length > 0 && receivers.length > 0) balanceEnergy(donors, receivers, incoming);

  // Mineral sharing after energy balancing: a terminal that sent energy this tick is used.
  try {
    shareMinerals(incoming);
  } catch (err) {
    logError("mineral share", err);
  }
}

function balanceEnergy(donors: Candidate[], receivers: Candidate[], incoming: Map<string, number>): void {
  donors.sort((a, b) => b.storage - a.storage);
  receivers.sort((a, b) => a.storage - b.storage);

  // Richest donor first, each to the neediest receiver it can afford; one send per room per run.
  const served = new Set<string>();
  for (const donor of donors) {
    for (const receiver of receivers) {
      if (served.has(receiver.room) || receiver.room === donor.room) continue;
      let outcome: ReturnType<typeof trySend> = "failed";
      try {
        outcome = trySend(donor, receiver, incoming);
      } catch (err) {
        logError(`terminal send ${donor.room} → ${receiver.room}`, err);
      }
      if (outcome === "sent") served.add(receiver.room);
      if (outcome !== "skip") break;
    }
  }
}

// ---------------------------------------------------------------------------
// Mineral sharing: sends
// ---------------------------------------------------------------------------

function shareMinerals(incoming: Map<string, number>): void {
  if (!CONFIG.terminal.shareMinerals) return;
  const byResource = shareRecipients();
  if (byResource.size > 0) {
    for (const name in Game.rooms) {
      const room = Game.rooms[name];
      if (room === undefined || room.controller?.my !== true) continue;
      try {
        shareFrom(getRoomState(room), byResource, incoming);
      } catch (err) {
        logError(`mineral share ${name}`, err);
      }
    }
  }
  if (Game.time % 1_000 === 0) {
    for (const [k, t] of shareLog) if (Game.time - t >= SHARE_BACK_TICKS) shareLog.delete(k);
  }
}

function shareBatch(state: RoomState, res: MineralConstant): { surplus: number; min: number; max: number; target: number } {
  const cfg = CONFIG.terminal;
  const stock = storedResource(state, res);
  const surplus = stock - cfg.mineralShareAbove;
  if (surplus >= cfg.shareBatchMin) {
    return { surplus, min: cfg.shareBatchMin, max: cfg.shareBatchMax, target: cfg.mineralShareAbove };
  }
  if (res === state.mineral?.mineralType) {
    return { surplus: stock - cfg.nativeMineralReserve, min: cfg.labSeedBatch, max: cfg.labSeedBatch, target: cfg.labSeedTarget };
  }
  return { surplus, min: cfg.shareBatchMin, max: cfg.shareBatchMax, target: cfg.mineralShareAbove };
}

/** At most one share send from this room's terminal (one terminal action per tick). */
function shareFrom(state: RoomState, byResource: Map<string, ShareRecipient[]>, incoming: Map<string, number>): void {
  const cfg = CONFIG.terminal;
  const terminal = state.terminal;
  if (terminal === undefined || terminal.cooldown > 0 || state.terminalUsed) return;
  const from = state.room.name;
  const energy = terminal.store.getUsedCapacity(RESOURCE_ENERGY);

  for (const res of BASE_MINERALS) {
    const list = byResource.get(res);
    if (list === undefined) continue;
    const stock = storedResource(state, res);
    const batch = shareBatch(state, res);
    const inTerminal = terminal.store.getUsedCapacity(res);
    if (batch.surplus < batch.min || inTerminal < batch.min) continue;

    // Neediest recipient first, cheapest to reach on ties.
    const cost1k = (to: string): number => Game.market.calcTransactionCost(1_000, from, to);
    const ordered = list
      .filter((r) => r.room !== from && r.stock < cfg.mineralShareTarget)
      .sort((a, b) => a.stock - b.stock || cost1k(a.room) - cost1k(b.room));
    for (const r of ordered) {
      // Never ship a mineral back to the room that shared it.
      const back = shareLog.get(`${r.room}>${from}|${res}`);
      if (back !== undefined && Game.time - back < SHARE_BACK_TICKS) continue;
      const free = r.terminal.store.getFreeCapacity() - (incoming.get(r.room) ?? 0);
      // The last term keeps the recipient at or below mineralShareAbove whatever the config says,
      // so it can never become a donor of what it received.
      const amount = Math.min(batch.max, batch.surplus, inTerminal, free, batch.target - r.stock);
      if (amount < batch.min) continue;
      const cost = Game.market.calcTransactionCost(amount, from, r.room);
      if (energy < CONFIG.market.minTerminalEnergy + cost) continue;

      const result = terminal.send(res, amount, r.room, "share");
      if (result !== OK) {
        logWarn(`terminal:share:${from}:${result}`, `terminal ${from} → ${r.room} share ${amount} ${res} failed (${result})`);
        return;
      }
      // One terminal action per tick: nothing else may use this terminal now.
      state.terminalUsed = true;
      const before = r.stock;
      r.stock += amount; // mineralShareNeed sees the send for the rest of the tick
      incoming.set(r.room, (incoming.get(r.room) ?? 0) + amount);
      shareLog.set(`${from}>${r.room}|${res}`, Game.time);
      count(from, "mo", amount);
      count(r.room, "mi", amount);
      const status = statuses.get(from);
      if (status !== undefined) status.lastShare = { to: r.room, resource: res, amount, tick: Game.time };
      logInfo(`terminal: shared ${amount} ${res} ${from} → ${r.room} (${stock} → ${r.room} ${before}, ${cost}e cost)`);
      return;
    }
  }
}

/** Latest status for the HUD (undefined when stale or the room has no terminal). */
export function terminalStatus(roomName: string): TerminalStatus | undefined {
  const s = statuses.get(roomName);
  if (s === undefined || Game.time - s.tick > CONFIG.terminal.intervalTicks) return undefined;
  return s;
}
