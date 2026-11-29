import assert from "node:assert/strict";
import { test } from "node:test";
import { World } from "./screeps.mjs";

function colony(world, name = "W1N1", energy = 24_000) {
  const room = world.room(name, { rcl: 6, capacity: 700, energy: 600 });
  world.structure(room, "spawn", 25, 25);
  const source = world.source(room, 10, 10);
  const container = world.structure(room, "container", 11, 11, { store: { energy: 1_000 } });
  const storage = world.structure(room, "storage", 27, 27, { store: { energy } });
  return { room, source, container, storage };
}

function labCluster(world, room) {
  return [
    world.structure(room, "lab", 24, 24),
    world.structure(room, "lab", 24, 26),
    world.structure(room, "lab", 26, 24),
  ];
}

test("an existing terminal site starts below the former 30k cutoff and pauses with a reserve", () => {
  const world = new World();
  const {room, storage} = colony(world);
  room.createConstructionSite(26, 26, "terminal");
  const builder = world.creep(room, "b", { role: "builder", x: 25, y: 26, store: { energy: 50 }, memory: { working: true } });
  const { bot } = world.load();
  const project = () => bot.constructionProject(bot.getRoomState(room));
  assert.equal(project(), room.sites[0]);
  bot.runBuilder(builder);
  assert.equal(world.intentsOf("build")[0]?.args[0], room.sites[0]);

  storage.store.energy = 16_000;
  world.tick();
  assert.equal(project(), room.sites[0]);
  storage.store.energy = 14_999;
  world.tick();
  assert.equal(project(), undefined);
  storage.store.energy = 19_999;
  world.tick();
  assert.equal(project(), undefined);
  storage.store.energy = 20_000;
  world.tick();
  assert.equal(project(), room.sites[0]);
});

test("funded construction throttles an existing upgrader while protecting controller downgrade", () => {
  const world = new World({ time: 1000 });
  const { room } = colony(world);
  room.createConstructionSite(26, 26, "terminal");
  const worker = world.creep(room, "u", { role: "upgrader", x: 24, y: 10, store: { energy: 50 }, memory: { working: true } });
  const { bot } = world.load();
  bot.runUpgrader(worker);
  assert.equal(world.intentsOf("upgradeController").length, 0);
  world.tick();
  world.tick();
  bot.runUpgrader(worker);
  assert.equal(world.intentsOf("upgradeController").length, 1);
  world.tick();
  room.controller.ticksToDowngrade = 4_900;
  bot.runUpgrader(worker);
  assert.equal(world.intentsOf("upgradeController").length, 2);
});

test("below surplus, core and perimeter ramparts above 5k get paced reinforcement", () => {
  const world = new World();
  const { room } = colony(world);
  world.structure(room, "tower", 24, 25, { store: { energy: 1_000 } });
  const core = world.structure(room, "rampart", 25, 25, { hits: 5_100, hitsMax: 30_000_000 });
  const perimeter = world.structure(room, "rampart", 45, 45, { hits: 5_100, hitsMax: 30_000_000 });
  const { bot } = world.load();
  bot.runDefense(room);
  assert.deepEqual(world.intentsOf("tower.repair").map((i) => i.target), [core.id]);
  core.hits = 25_000;
  world.tick();
  bot.runDefense(room);
  assert.equal(world.intentsOf("tower.repair").length, 1);
  for (let i = 0; i < 9; i++) world.tick();
  bot.runDefense(room);
  assert.equal(world.intentsOf("tower.repair")[1]?.target, perimeter.id);
});

test("two far towers can combine enough repair to save an imminently decaying rampart", () => {
  const world = new World();
  const { room } = colony(world, "W1N1", 12_000);
  for (const x of [20, 21]) world.structure(room, "tower", x, 21, { store: { energy: 490 } });
  const wall = world.structure(room, "rampart", 45, 45, { hits: 1, hitsMax: 30_000_000, ticksToDecay: 1 });
  const { bot } = world.load();
  bot.runDefense(room);
  assert.deepEqual(world.intentsOf("tower.repair").map((i) => i.target), [wall.id, wall.id]);
});

test("lab status names the missing terminal, then a room can start a cluster at 35k", () => {
  const world = new World();
  const {room, storage} = colony(world);
  const { bot, ctx } = world.load();
  bot.runLabs(room);
  assert.match(ctx.labs(room.name), /waiting for terminal/);
  world.structure(room, "terminal", 27, 26);
  world.tick();
  bot.runLabs(room);
  assert.match(ctx.labs(room.name), /waiting for storage \(35k\)/);
  storage.store.energy = 35_000;
  world.tick();
  bot.loop();
  const labSites = room.sites.filter((site) => site.structureType === "lab");
  assert.equal(labSites.length, 3);
  world.tick();
  assert.equal(bot.constructionProject(bot.getRoomState(room)), labSites[0]);
  bot.runLabs(room);
  assert.match(ctx.labs(room.name), /building labs/);
  assert.deepEqual(world.errors(), []);
});

test("three labs make a simple recipe from small stock as haulers load both inputs", () => {
  const world = new World();
  const {room} = colony(world, "W1N1", 40_000);
  const depot = world.structure(room, "terminal", 27, 26, { store: { energy: 20_000, H: 100, K: 100, GH: 100 } });
  const [first, second, output] = labCluster(world, room);
  const hauler = world.creep(room, "a", { role: "hauler", body: ["carry", "carry", "move"], x: 27, y: 25 });
  world.creep(room, "b", { role: "hauler" });
  const { bot, ctx } = world.load();
  bot.runLabs(room);
  assert.match(ctx.labs(room.name), /waiting for .* delivery/);
  bot.runHauler(hauler);
  const withdrawal = world.intentsOf("withdraw").at(-1);
  assert.equal(withdrawal?.args[0], depot);
  const reagent = withdrawal.args[1];
  depot.store[reagent] -= withdrawal.args[2];
  hauler.store[reagent] = withdrawal.args[2];

  hauler.pos = new ctx.RoomPosition(25, 25, room.name);
  world.tick();
  bot.runHauler(hauler);
  const transfer = world.intentsOf("transfer").at(-1);
  assert.ok(transfer?.args[0] === first || transfer?.args[0] === second);
  transfer.args[0].store[reagent] = transfer.args[2];
  hauler.store[reagent] = 0;

  const next = reagent === "H" ? "K" : "H";
  const other = transfer.args[0] === first ? second : first;
  other.store[next] = 100;
  depot.store[next] = 0;
  world.tick();
  bot.runLabs(room);
  assert.equal(world.intentsOf("runReaction")[0]?.product, "KH");
  assert.equal(world.intentsOf("runReaction")[0]?.structure, output.id);
  assert.match(ctx.labs(room.name), /KH \| 1 reacting/);
});

test("native mineral sharing seeds a lab room without waiting for 13k of the mineral", () => {
  const world = new World();
  const {room: from, storage} = colony(world, "W1N1", 40_000);
  const {room: to} = colony(world, "W1N2", 40_000);
  world.mineral(from, 12, 13, "H");
  world.mineral(to, 12, 13, "K");
  storage.store.H = 1_600;
  const sender = world.structure(from, "terminal", 27, 26, { store: { energy: 20_000 } });
  world.structure(to, "terminal", 27, 26, { store: { energy: 20_000 } });
  labCluster(world, to);
  const { bot } = world.load();
  const staged = bot.mineralShareStaging(bot.getRoomState(from));
  assert.equal(staged[0]?.resource, "H");
  assert.equal(staged[0]?.amount, 500);
  storage.store.H -= 500;
  sender.store.H = 500;
  for (let i = 0; i < 10; i++) world.tick();
  bot.runTerminals();
  const send = world.intentsOf("send")[0];
  assert.equal(send?.structure, sender.id);
  assert.deepEqual(send.args.slice(0, 3), ["H", 500, to.name]);
});

test("after the wait timeout a claimer leaves room for a viable upgrader", () => {
  const world = new World({ gcl: 2 });
  const {room, source} = colony(world);
  world.Memory.settings.expansionTarget = "W1N2";
  world.creep(room, "m", { role: "harvester", body: ["work", "work", "work", "work", "work", "move"], memory: { sourceId: source.id } });
  world.creep(room, "u", { role: "upgrader" });
  for (let i = 0; i < 2; i++) world.creep(room, "h" + i, { role: "hauler" });
  const { bot } = world.load();
  for (let i = 0; i < bot.CONFIG.spawn.maxWaitTicks; i++) {
    bot.runExpansion();
    bot.runSpawns(room, bot.creepsOf(room.name));
    world.tick();
  }
  assert.equal(world.intentsOf("spawnCreep").length, 0);
  bot.runExpansion();
  bot.runSpawns(room, bot.creepsOf(room.name));
  assert.equal(world.intentsOf("spawnCreep")[0]?.memory.role, "upgrader");
  assert.equal(world.Memory.settings.expansionTarget, "W1N2");
});

test("hauler falls back to an adjacent source container after finding blocked storage", () => {
  const world = new World();
  const {room, storage, container} = colony(world);
  const hauler = world.creep(room, "h", { role: "hauler", x: 12, y: 12 });
  const { bot, ctx } = world.load();
  const search = ctx.PathFinder.search;
  ctx.PathFinder.search = (from, goal, options) => goal.pos?.isEqualTo(storage.pos)
    ? { path: [], ops: 1, cost: 0, incomplete: true }
    : search(from, goal, options);
  bot.runHauler(hauler);
  world.tick();
  bot.runHauler(hauler);
  assert.equal(world.intentsOf("withdraw")[0]?.args[0], container);
});

test("expansion reselects a viable parent after storage is lost", () => {
  const world = new World({ gcl: 4 });
  const first = colony(world, "W1N1");
  const second = colony(world, "W2N1");
  world.Memory.settings.expansionTarget = "W1N2";
  const { bot } = world.load();
  bot.runExpansion();
  assert.equal(bot.expansionStatus().parent, first.room.name);
  first.room.storage = undefined;
  world.tick();
  bot.runExpansion();
  assert.equal(bot.expansionStatus().parent, second.room.name);
});

test("scoutClaims ranks viable, fresh two-exit colonies without changing the target", () => {
  const world = new World({ gcl: 4 });
  colony(world, "W1N1");
  world.Memory.rooms.W1N2 = { lastSeen: world.time, sourceCount: 1 };
  world.Memory.rooms.W1N3 = { lastSeen: world.time, sourceCount: 2 };
  world.Memory.rooms.W2N1 = { lastSeen: world.time, sourceCount: 2, owner: "other" };
  world.Memory.rooms.W2N2 = { lastSeen: world.time, sourceCount: 2, reserver: "other" };
  const { ctx } = world.load();
  assert.match(ctx.scoutClaims(), /^<pre>W1N3 .*2 rooms from W1N1/);
  assert.doesNotMatch(ctx.scoutClaims(), /W2N[12]/);
  assert.equal(world.Memory.settings.expansionTarget, undefined);
});
test("the bot saves for the first lab cluster while a finished terminal room is below 35k", () => {
  const world = new World({ time: 1000 });
  const { room } = colony(world, "W1N1", 31_000);
  world.structure(room, "terminal", 27, 26);
  const worker = world.creep(room, "u", { role: "upgrader", x: 24, y: 10, store: { energy: 50 }, memory: { working: true } });
  const { bot } = world.load();
  bot.runUpgrader(worker);
  assert.equal(world.intentsOf("upgradeController").length, 0);
});

test("lab placement completes a reaction cluster around a single existing lab at RCL 6", () => {
  const world = new World();
  const {room} = colony(world, "W1N1", 35_000);
  world.structure(room, "terminal", 27, 26);
  const original = world.structure(room, "lab", 32, 32);
  const { bot } = world.load();
  bot.loop();
  const sites = room.sites.filter((site) => site.structureType === "lab");
  assert.equal(sites.length, 2);
  assert.ok(sites.every((site) => site.pos.inRangeTo(original, 2)));
});
