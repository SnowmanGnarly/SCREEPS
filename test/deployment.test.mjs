import assert from "node:assert/strict";
import { test } from "node:test";
import { deploymentModules } from "../scripts/screeps-modules.mjs";
import { World } from "./screeps.mjs";

const dist = new URL("../dist/", import.meta.url);

test("the deployment includes a short main and named modules, with a one-file fallback", () => {
  const modular = deploymentModules(dist);
  assert.ok(modular.main.trimEnd().split("\n").length <= 10);
  for (const name of ["main", "kernel_SpawnManager", "kernel_DefenseManager", "kernel_LabManager", "roles_hauler", "utils_telemetry"]) {
    assert.ok(modular[name], "missing module " + name);
  }
  assert.deepEqual(Object.keys(deploymentModules(dist, true)), ["main"]);
});

test("the production build boots, runs a warm tick and recovers after a global reset", () => {
  const world = new World();
  const room = world.room("W1N1", { rcl: 2, energy: 300, capacity: 300 });
  world.structure(room, "spawn", 25, 25);
  world.source(room, 10, 10);
  const initial = world.load(true);
  assert.equal(typeof initial.bot.loop, "function");
  initial.bot.loop();
  world.tick();
  initial.bot.loop();
  world.tick();
  const reset = world.load(true);
  reset.bot.loop();
  assert.deepEqual(world.errors(), []);
  assert.match(reset.ctx.stats("W1N1"), /W1N1/);
});
