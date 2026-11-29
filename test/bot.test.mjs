// Behavioural tests against the bundled bot in a mocked engine (test/screeps.mjs).
// Run with `npm test` (bundles first). Each test builds its own World, so heap state never leaks.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { World } from "./screeps.mjs";

/** An owned room with a spawn, one source with a container, and optionally a storage. */
function ownedRoom(world, name = "W1N1", opts = {}) {
  const room = world.room(name, { rcl: opts.rcl ?? 4, energy: opts.energy ?? 550, capacity: opts.capacity ?? 550 });
  world.structure(room, "spawn", 25, 25);
  const source = world.source(room, 10, 10);
  world.structure(room, "container", 11, 11);
  if (opts.storage !== undefined) world.structure(room, "storage", 27, 27, { store: { energy: opts.storage } });
  return { room, source };
}

/** The review's RCL 4 room: 1 static harvester, `haulers` haulers, `upgraders` upgraders, 25k storage. */
function economyRoom(world, opts = {}) {
  const { room, source } = ownedRoom(world, "W1N1", { storage: 25_000, ...opts });
  world.creep(room, "h1", { role: "harvester", body: ["work", "work", "work", "work", "work", "move"], memory: { sourceId: source.id }, x: 11, y: 11 });
  for (let i = 0; i < (opts.haulers ?? 2); i++) world.creep(room, `hl${i}`, { role: "hauler", body: ["carry", "carry", "move"] });
  for (let i = 0; i < (opts.upgraders ?? 1); i++) world.creep(room, `u${i}`, { role: "upgrader" });
  return room;
}

const spawned = (world) => world.intentsOf("spawnCreep");

describe("claimRoom()", () => {
  function setup(status) {
    const world = new World({ gcl: 2, status });
    ownedRoom(world, "W1N1", { rcl: 3 });
    const { ctx } = world.load();
    return { world, ctx, target: () => world.Memory.settings?.expansionTarget };
  }

  test("refuses highways and Source Keeper rooms without touching Memory", () => {
    const { ctx, target } = setup();
    assert.match(ctx.claimRoom("W10N10"), /no controller/);
    assert.match(ctx.claimRoom("W5N5"), /no controller/);
    assert.equal(target(), undefined);
  });

  test("normalizes case and spaces", () => {
    const { ctx, target } = setup();
    assert.match(ctx.claimRoom("w1n2"), /^Expansion target set to W1N2/);
    assert.equal(target(), "W1N2");
    ctx.claimRoom("  W1N3 ");
    assert.equal(target(), "W1N3");
  });

  test("refuses closed rooms, non-room names, non-strings and our own finished rooms", () => {
    const { ctx, target } = setup({ W1N4: "closed" });
    ctx.claimRoom("W1N3");
    assert.match(ctx.claimRoom("W1N4"), /closed/);
    assert.match(ctx.claimRoom("hello"), /not a room name/);
    assert.match(ctx.claimRoom(42), /expects a room name/);
    assert.match(ctx.claimRoom("W1N1"), /already yours/);
    assert.equal(target(), "W1N3", "a refused call keeps the previous target");
  });

  test("null clears, no argument shows", () => {
    const { ctx, target } = setup();
    ctx.claimRoom("W1N2");
    assert.match(ctx.claimRoom(), /W1N2/);
    assert.match(ctx.claimRoom(null), /cleared/);
    assert.equal(target(), undefined);
  });
});

describe("runClaimer()", () => {
  function setup(memoryTarget) {
    const world = new World({ gcl: 2 });
    ownedRoom(world, "W1N1");
    const highway = world.room("W10N10", { controller: false });
    const creep = world.creep(highway, "c1", { role: "claimer", home: "W1N1", memory: { targetRoom: "W10N10" } });
    world.Memory.settings.expansionTarget = memoryTarget;
    const { bot } = world.load();
    bot.runClaimer(creep);
    return world;
  }

  test("in a room without a controller: suicides and clears the matching target", () => {
    const world = setup("W10N10");
    assert.equal(world.intentsOf("suicide").length, 1);
    assert.equal(world.Memory.settings.expansionTarget, undefined);
    assert.ok(world.logs.some((l) => l.includes("was cleared")));
  });

  test("leaves a different target alone", () => {
    const world = setup("W2N2");
    assert.equal(world.intentsOf("suicide").length, 1);
    assert.equal(world.Memory.settings.expansionTarget, "W2N2");
  });
});

describe("spawn queue", () => {
  function run(world, room) {
    const { bot } = world.load();
    bot.runExpansion();
    bot.runSpawns(room, bot.creepsOf(room.name));
    return bot;
  }

  test("a parent below claimer capacity never queues a claimer; the 2nd upgrader spawns", () => {
    const world = new World({ gcl: 2 });
    const room = economyRoom(world, { capacity: 550, energy: 550 });
    world.Memory.settings.expansionTarget = "W1N2";
    const bot = run(world, room);
    assert.equal(bot.expansionStatus().phase, "no-parent");
    assert.match(bot.expansionStatus().detail, /650 energy capacity/);
    const s = spawned(world);
    assert.equal(s.length, 1);
    assert.equal(s[0].memory.role, "upgrader");
  });

  test("with enough capacity the claimer is still requested first", () => {
    const world = new World({ gcl: 2 });
    const room = economyRoom(world, { capacity: 700, energy: 700 });
    world.Memory.settings.expansionTarget = "W1N2";
    const bot = run(world, room);
    assert.equal(bot.expansionStatus().phase, "claiming");
    assert.deepEqual(spawned(world).map((i) => i.memory.role), ["claimer"]);
  });

  test("a non-urgent request with no possible body is skipped, not a queue stall", () => {
    const world = new World({ gcl: 1 });
    const room = economyRoom(world, { upgraders: 0 });
    room.createConstructionSite(30, 30, "extension"); // gives a builder request (priority 50)
    world.intents.length = 0;
    const { bot } = world.load();
    bot.CONFIG.storage.midUpgraderRepeats = 0; // a mis-set cap: no upgrader body can exist
    bot.runSpawns(room, bot.creepsOf(room.name));
    assert.deepEqual(spawned(world).map((i) => i.memory.role), ["builder"]);
    assert.ok(world.logs.some((l) => l.includes("skipping upgrader")));
  });

  test("an affordable-later top request still waits; cheaper lower priorities don't jump ahead", () => {
    const world = new World({ gcl: 1 });
    const room = economyRoom(world, { capacity: 700, energy: 100 });
    run(world, room);
    assert.equal(spawned(world).length, 0);
  });
});

describe("emergency recovery", () => {
  function collapsed(opts) {
    const world = new World();
    const { room } = ownedRoom(world, "W1N1", { rcl: 2, capacity: 600, energy: opts.energy });
    if (opts.hauler) world.creep(room, "hl0", { role: "hauler", body: ["carry", "carry", "move"] });
    const { bot } = world.load();
    bot.runSpawns(room, bot.creepsOf(room.name));
    return world;
  }

  test("no harvesters, no haulers, 600 energy: spawns a creep that can carry, not a 5-WORK miner", () => {
    const s = spawned(collapsed({ energy: 600 }));
    assert.equal(s.length, 1);
    assert.ok(s[0].body.includes("carry"), `got [${s[0].body}]`);
    assert.equal(s[0].memory.role, "harvester");
  });

  test("below 200 energy it waits cleanly", () => {
    const world = collapsed({ energy: 150 });
    assert.equal(spawned(world).length, 0);
    assert.deepEqual(world.errors(), []);
  });

  test("with a hauler alive, the static miner is the right recovery and goes ahead", () => {
    const s = spawned(collapsed({ energy: 600, hauler: true }));
    assert.equal(s.length, 1);
    assert.equal(s[0].body.filter((p) => p === "work").length, 5);
  });
});

describe("tick smoke + console commands", () => {
  function twoTicks() {
    const world = new World();
    const room = world.room("W1N1", { rcl: 2, energy: 300, capacity: 300 });
    world.structure(room, "spawn", 25, 25);
    world.source(room, 10, 10);
    world.source(room, 40, 40);
    world.creep(room, "h1", { role: "harvester", x: 11, y: 11 });
    world.creep(room, "u1", { role: "upgrader", x: 25, y: 12 });
    const { bot, ctx } = world.load();
    bot.loop(); // cold global
    world.tick();
    bot.loop(); // warm global (memory cache path)
    return { world, ctx };
  }

  test("cold + warm ticks run with zero errors; hud, cpu and cpuReport answer", () => {
    const { world, ctx } = twoTicks();
    assert.deepEqual(world.errors(), []);
    assert.equal(typeof ctx.hud(), "string");
    assert.equal(typeof ctx.cpu(), "string");
    assert.equal(typeof ctx.cpuReport(), "string");
  });

  test("stats(10) covers every room; room-filtered forms keep working", () => {
    const { ctx } = twoTicks();
    assert.match(ctx.stats(10), /\nW1N1 /);
    assert.match(ctx.stats(), /\nW1N1 /);
    assert.match(ctx.stats("W1N1", 10), /\nW1N1 /);
    assert.match(ctx.stats("w1n1"), /\nW1N1 /);
    assert.match(ctx.stats(Number.NaN), /\nW1N1 /);
    assert.doesNotMatch(ctx.stats("W9N9"), /\nW1N1 /);
  });
});
