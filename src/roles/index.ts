// Role registry. Each role is a state machine: (creep) => void.

import { logWarn } from "../utils/logger";
import { runBuilder } from "./builder";
import { runClaimer } from "./claimer";
import { runDefender } from "./defender";
import { runHarvester } from "./harvester";
import { runHauler } from "./hauler";
import { runMineralHarvester } from "./mineralHarvester";
import { runPioneer } from "./pioneer";
import { runRemoteHarvester } from "./remoteHarvester";
import { runRemoteHauler } from "./remoteHauler";
import { runReserver } from "./reserver";
import { runScout } from "./scout";
import { runUpgrader } from "./upgrader";

export type RoleRunner = (creep: Creep) => void;

export const ROLE_RUNNERS: Partial<Record<RoleName, RoleRunner>> = {
  harvester: runHarvester,
  hauler: runHauler,
  upgrader: runUpgrader,
  builder: runBuilder,
  scout: runScout,
  reserver: runReserver,
  remoteHarvester: runRemoteHarvester,
  remoteHauler: runRemoteHauler,
  claimer: runClaimer,
  pioneer: runPioneer,
  mineralHarvester: runMineralHarvester,
  defender: runDefender,
};

export function runCreep(creep: Creep): void {
  const role = creep.memory.role as RoleName | undefined;
  const runner = role === undefined ? undefined : ROLE_RUNNERS[role];
  if (runner === undefined) {
    logWarn(`norole:${role ?? "none"}`, `No runner for role "${role ?? "none"}" (e.g. ${creep.name}) — creep idles.`);
    return;
  }
  runner(creep);
}
