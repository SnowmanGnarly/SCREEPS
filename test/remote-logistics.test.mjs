import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSTANTS, RoomPosition, World } from "./screeps.mjs";

const HOME = "W1N1";
const REMOTE = "W2N1";

function setup() {
  const world = new World();
  const home = world.room(HOME, { rcl: 4, capacity: 1_500, energy: 1_500 });
  world.structure(home, "spawn", 25, 25, { store: { energy: 300 } });
  const storage = world.structure(home, "storage", 27, 27, { store: { energy: 25_000 } });
  const source = world.source(home, 10, 10);
  world.structure(home, "container", 11, 11);
  const remote = world.room(REMOTE);
  const remoteSource = world.source(remote, 42, 25);
  world.Memory.rooms[REMOTE] = { lastSeen: world.time, sourceCount: 1 };
  const { bot, ctx } = world.load();
  return { world, home, remote, storage, source, remoteSource, bot, ctx };
}

function completeRoute(ctx, length, room = REMOTE) {
  const path = Array.from({ length }, (_, i) => new RoomPosition(49 - i, 25, room));
  ctx.PathFinder.search = () => ({ path, ops: path.length, cost: path.length, incomplete: false });
  return path;
}

test("incomplete remote paths use the conservative fallback instead of sizing for the partial path", () => {
  const { world, home, remote, bot, ctx } = setup();
  world.creep(remote, "remote miner", { role: "remoteHarvester", home: HOME, memory: { targetRoom: REMOTE } });
  const path = [new RoomPosition(28, 28, HOME)];
  ctx.PathFinder.search = () => ({ path, ops: 1, cost: 1, incomplete: true });
  const state = bot.getRoomState(home);
  bot.refreshRemotes(state, bot.creepsOf(HOME));
  assert.equal(bot.remoteRoundTrip(state, REMOTE), 140);
  const hauler = bot.remoteRequests(state, bot.creepsOf(HOME)).find(({role}) => role === "remoteHauler");
  assert.equal(hauler?.maxRepeats, 14);
});

test("only unpaved swamps increase the estimated loaded return time", () => {
  const { world, home, remote, bot, ctx } = setup();
  const path = completeRoute(ctx, 10);
  world.terrains.set(REMOTE, {
    get: (x, y) => y === 25 && x >= 45 ? CONSTANTS.TERRAIN_MASK_SWAMP : 0,
  });
  world.structure(remote, "road", path[0].x, path[0].y);
  const state = bot.getRoomState(home);
  // Ten steps each way, four unpaved swamp steps at four extra ticks, and twenty turnaround ticks.
  assert.equal(bot.remoteRoundTrip(state, REMOTE), 56);
});

test("a route estimate belongs to its home storage as well as the destination", () => {
  const { world, remote, home, bot, ctx } = setup();
  const second = world.room("W2N2", { rcl: 4 });
  world.structure(second, "storage", 28, 28);
  completeRoute(ctx, 10, remote.name);
  assert.equal(bot.remoteRoundTrip(bot.getRoomState(home), REMOTE), 40);
  completeRoute(ctx, 40, remote.name);
  // A completed route from another home needs its own estimate even in the same tick.
  ctx.Game.rooms[second.name] = second;
  assert.equal(bot.remoteRoundTrip(bot.getRoomState(second), REMOTE), 100);
});

test("the role measures each loaded arrival once and sizing waits for two samples", () => {
  const { world, remote, home, bot, storage, ctx } = setup();
  completeRoute(ctx, 30);
  const h = world.creep(remote, "rh", {
    role: "remoteHauler", home: HOME, memory: { targetRoom: REMOTE, working: true }, store: { energy: 100 },
    body: ["carry", "carry", "move", "move"], x: 45, y: 25,
  });
  h.store.energy = 100;
  bot.telemetryStartTick();

  function returnAfter(ticks) {
    h.room = remote;
    h.pos = new RoomPosition(45, 25, REMOTE);
    bot.runRemoteHauler(h);
    world.time += ticks;
    h.room = home;
    h.pos = new RoomPosition(storage.pos.x + 1, storage.pos.y, HOME);
    bot.runRemoteHauler(h);
    bot.runRemoteHauler(h); // still beside storage before delivery resolves
  }
  returnAfter(40);
  assert.equal(bot.remoteRoundTrip(bot.getRoomState(home), REMOTE), 80);
  returnAfter(60);
  assert.equal(bot.remoteRoundTrip(bot.getRoomState(home), REMOTE), 95);
  bot.telemetryEndTick(1);
  assert.match(ctx.stats(HOME), /loaded return 50\.0t \(2 trips\)/);
});

test("stats subtracts only known remote spawn costs and credits a hauler that died on delivery", () => {
  const { world, home, source, bot, ctx } = setup();
  world.creep(home, "h", { role: "harvester", body: ["work", "work", "work", "work", "work", "move"], memory: { sourceId: source.id } });
  for (let i = 0; i < 2; i++) world.creep(home, "local-hauler" + i, { role: "hauler" });
  world.creep(home, "local-upgrader0", { role: "upgrader" });
  world.creep(home, "local-upgrader1", { role: "upgrader" });
  const hauler = world.creep(home, "remote-hauler", { role: "remoteHauler", memory: { targetRoom: REMOTE } });
  ctx.RawMemory.segments[90] = JSON.stringify({
    v: 1,
    w: [{ t: world.time - 100, n: 100, cpu: [0, 0, 10_000], top: [], r: { [HOME]: { rd: 25_000 } } }],
  });

  bot.telemetryStartTick();
  const creeps = bot.creepsOf(HOME);
  bot.refreshRemotes(bot.getRoomState(home), creeps);
  bot.runSpawns(home, creeps);
  assert.equal(world.intentsOf("spawnCreep")[0]?.memory.role, "remoteHarvester");
  bot.telemetryEndTick(1);

  home.getEventLog = () => [{
    event: CONSTANTS.EVENT_TRANSFER, objectId: hauler.id,
    data: { targetId: home.storage.id, amount: 1_000, resourceType: "energy" },
  }];
  delete world.creeps[hauler.name];
  world.byId.delete(hauler.id);
  world.tick();
  bot.telemetryStartTick();
  bot.telemetryEndTick(1);
  // A remote harvester costs 800 energy. 1000 delivered less 800 over two tracked ticks is 100/t.
  assert.match(ctx.stats(HOME), /remote net after spawns 100\.0\/t/);
  assert.match(ctx.stats(HOME), /remote in 254\.9\/t/);
});
