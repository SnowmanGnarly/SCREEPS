// Test bundle entry (rollup.test.config.mjs → test/.bundle/bot.cjs). Importing main.ts registers
// the console commands exactly as the live bundle does; the rest are internals the tests drive.
export { loop } from "../src/main.ts";
export { CONFIG } from "../src/config.ts";
export { creepsOf } from "../src/kernel/creepIndex.ts";
export { expansionStatus, runExpansion } from "../src/kernel/ExpansionManager.ts";
export { runSpawns } from "../src/kernel/SpawnManager.ts";
export { runClaimer } from "../src/roles/claimer.ts";
export { runRemoteHarvester } from "../src/roles/remoteHarvester.ts";
export { runRemoteHauler } from "../src/roles/remoteHauler.ts";
export { runReserver } from "../src/roles/reserver.ts";
export { runDefense } from "../src/kernel/DefenseManager.ts";
export { runLabs, labTasks, labStatus } from "../src/kernel/LabManager.ts";
export { constructionProject, getRoomState } from "../src/kernel/roomState.ts";
export { runTerminals, mineralShareStaging } from "../src/kernel/TerminalManager.ts";
export { runBuilder } from "../src/roles/builder.ts";
export { runHauler } from "../src/roles/hauler.ts";
export { runUpgrader } from "../src/roles/upgrader.ts";
export { refreshRemotes, remoteRequests } from "../src/kernel/RemoteManager.ts";
export { remoteRoundTrip } from "../src/kernel/remoteHauling.ts";
export { telemetryStartTick, telemetryEndTick } from "../src/utils/telemetry.ts";
