// Exit tiles: a creep left standing on x/y = 0 or 49 is moved through the exit by the engine at the
// end of the tick, so a remote creep that arrives on one and then has nothing to do bounces between
// the two rooms forever. Every remote role must step off the exit tile before it idles.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { RoomPosition, World } from "./screeps.mjs";

const HOME = "W1N1";
const REMOTE = "W2N1"; // west of HOME: HOME's x = 0 column leads here, REMOTE's x = 49 leads home

const onExit = (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49;

/** The creep's movement intents this tick (travelTo issues moveByPath). */
const moves = (world, name) =>
  world.intents.filter((i) => i.creep === name && (i.kind === "moveByPath" || i.kind === "move" || i.kind === "moveTo"));

/** Asserts exactly one moveByPath whose next step leaves the exit tile into `roomName`. */
function assertStepsOffExit(world, creep, roomName) {
  const m = moves(world, creep.name);
  assert.equal(m.length, 1, `${creep.name} must move off the exit tile (got ${m.length} move intents)`);
  assert.equal(m[0].kind, "moveByPath");
  const next = m[0].args[0][0];
  assert.ok(next !== undefined, "path must have a first step");
  assert.equal(next.roomName, roomName);
  assert.ok(!onExit(next), `first step (${next.x},${next.y}) is still an exit tile`);
  assert.ok(creep.pos.isNearTo(next), "first step must be adjacent");
}

/** Home at RCL 4: spawn full, storage full, no extensions / towers / terminal / upgraders → every sink full. */
function fullHome(world, opts = {}) {
  const room = world.room(HOME, { rcl: 4, energy: 300, capacity: 300 });
  world.structure(room, "spawn", 25, 25, { store: { energy: 300 } });
  world.structure(room, "storage", 25, 30, { store: { energy: opts.storage ?? 1_000_000 } });
  return room;
}

function remoteHauler(world, room, x, y, opts = {}) {
  return world.creep(room, "rh1", {
    role: "remoteHauler",
    home: HOME,
    x,
    y,
    body: ["carry", "carry", "move", "move"],
    store: { energy: opts.energy ?? 100 },
    memory: { targetRoom: REMOTE, working: opts.working ?? true },
  });
}

describe("remote hauler on an exit tile", () => {
  test("arriving home on an exit tile with storage and every sink full, it steps into the room", () => {
    const world = new World();
    const home = fullHome(world);
    const c = remoteHauler(world, home, 0, 25);
    const { bot } = world.load();
    bot.runRemoteHauler(c);
    assertStepsOffExit(world, c, HOME);
    assert.deepEqual(world.errors(), []);
  });

  test("inside home with every sink full it still just waits (no behaviour change off the exit)", () => {
    const world = new World();
    const home = fullHome(world);
    const c = remoteHauler(world, home, 10, 25);
    const { bot } = world.load();
    bot.runRemoteHauler(c);
    assert.deepEqual(world.intents.filter((i) => i.creep === c.name), []);
  });

  test("arriving home on an exit tile with room in storage, it heads for storage as before", () => {
    const world = new World();
    const home = fullHome(world, { storage: 10_000 });
    const c = remoteHauler(world, home, 0, 25);
    const { bot } = world.load();
    bot.runRemoteHauler(c);
    assertStepsOffExit(world, c, HOME);
    const path = moves(world, c.name)[0].args[0];
    const storage = home.storage;
    assert.ok(path[path.length - 1].isNearTo(storage), "the path ends next to storage");
  });

  test("arriving at the remote on an exit tile with nothing to collect and its wait container in range, it steps in", () => {
    const world = new World();
    fullHome(world);
    const remote = world.room(REMOTE, { rcl: 0 });
    world.source(remote, 46, 24);
    world.structure(remote, "container", 47, 25, { store: { energy: 0 } }); // range 2 of the exit tile
    const c = remoteHauler(world, remote, 49, 25, { energy: 0, working: false });
    const { bot } = world.load();
    bot.runRemoteHauler(c);
    assertStepsOffExit(world, c, REMOTE);
  });
});

describe("other remote roles on an exit tile of their target", () => {
  function remoteRoom(world) {
    fullHome(world);
    const remote = world.room(REMOTE, { rcl: 0, controllerX: 40, controllerY: 25 });
    const source = world.source(remote, 45, 25);
    return { remote, source };
  }

  test("remote harvester steps into the room first, then works normally", () => {
    const world = new World();
    const { remote, source } = remoteRoom(world);
    const c = world.creep(remote, "rm1", {
      role: "remoteHarvester", home: HOME, x: 49, y: 25, body: ["work", "work", "carry", "move"],
      memory: { targetRoom: REMOTE, sourceId: source.id },
    });
    const { bot } = world.load();
    bot.runRemoteHarvester(c);
    assertStepsOffExit(world, c, REMOTE);

    // Once inside (next to the source), it harvests exactly as before.
    world.tick();
    world.intents.length = 0;
    c.pos = new RoomPosition(46, 25, REMOTE);
    bot.runRemoteHarvester(c);
    assert.ok(world.intents.some((i) => i.creep === c.name && i.kind === "harvest"));
  });

  test("reserver steps into the room first, then reserves normally", () => {
    const world = new World();
    const { remote } = remoteRoom(world);
    const c = world.creep(remote, "rs1", {
      role: "reserver", home: HOME, x: 49, y: 25, body: ["claim", "move"], memory: { targetRoom: REMOTE },
    });
    const { bot } = world.load();
    bot.runReserver(c);
    assertStepsOffExit(world, c, REMOTE);

    world.tick();
    world.intents.length = 0;
    c.pos = new RoomPosition(41, 25, REMOTE);
    bot.runReserver(c);
    assert.ok(world.intents.some((i) => i.creep === c.name && i.kind === "reserveController"));
  });
});
