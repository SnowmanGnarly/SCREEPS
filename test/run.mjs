import { spawnSync } from "node:child_process";

for (const build of ["single", "modular"]) {
  console.log("\nTesting the " + build + " build");
  const run = spawnSync(process.execPath, ["--test", "test/*.test.mjs"], {
    env: { ...process.env, SCREEPS_TEST_BUILD: build },
    stdio: "inherit",
  });
  if (run.error) throw run.error;
  if (run.status !== 0) process.exit(run.status ?? 1);
}
