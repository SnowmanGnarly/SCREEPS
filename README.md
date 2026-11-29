# SCREEPS

[![Architecture diagram of snowmangnarly/screeps](https://gitdiagram.com/snowmangnarly/screeps/diagram.png)](https://gitdiagram.com/snowmangnarly/screeps?utm_source=readme&utm_medium=picture)

[![CI](https://github.com/SnowmanGnarly/SCREEPS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SnowmanGnarly/SCREEPS/actions/workflows/ci.yml)

**A modular TypeScript bot for [Screeps: World](https://screeps.com/a/).** It runs owned rooms from the first spawn through remote mining, expansion, terminal logistics, and late-game industry. Each room has its own economy and defense decisions, while an empire manager coordinates shared resources and expansion.

[What it does](#what-it-does) · [Quick start](#quick-start) · [Deploy](#deploy-to-screeps) · [Source guide](#source-guide) · [Console commands](#console-commands) · [Troubleshooting](#troubleshooting)

## What it does

| System | How it works |
| --- | --- |
| **Spawning and recovery** | Builds a priority queue from room demand, scales bodies to available energy, and can bootstrap harvesting after the economy collapses. After a sustained wait, affordable requests can proceed. |
| **Energy and construction** | Moves energy through source containers, haulers, links, and storage. Terminal and lab projects get a construction budget while upgrading slows to protect the reserve. |
| **Remote mining** | Scouts adjacent mining rooms, dispatches miners and reservers, and starts with terrain-based hauling estimates. Once it sees two recent loaded returns, it uses measured return times to size hauling. |
| **Defense** | Coordinates towers and defenders, prioritizes repairs needed to survive rampart decay, and reinforces core and perimeter ramparts toward different hit targets. |
| **Labs and industry** | Plans lab clusters, moves reagents with haulers, runs reactions, handles boosting, and coordinates terminals, mineral sharing, market sales, factories, and power processing as structures become available. |
| **Expansion and telemetry** | Ranks scouted rooms for manual claim selection. The HUD and console report CPU, storage, spawning, defense, remote income, and lab activity. |

### Colony progression

| Stage | What the bot can bring online |
| --- | --- |
| **RCL 1–3** | Starter harvesting, source and controller containers, early construction, and tower defense |
| **RCL 4–5** | Storage, adjacent remote mining, core ramparts, and a link network |
| **RCL 6** | Terminal logistics, mineral extraction, and the first reaction lab cluster |
| **RCL 7–8** | Larger lab clusters, factory production, observer scouting, and power processing where the room meets the required conditions |

## Quick start

Use **Node.js 24** and **npm**.

```sh
git clone https://github.com/SnowmanGnarly/SCREEPS.git
cd SCREEPS
npm ci
npm run check
```

| Command | Result |
| --- | --- |
| `npm run typecheck` | Checks the TypeScript types |
| `npm test` | Builds and runs the mock-engine suite against both deployment formats |
| `npm run build` | Generates the Screeps modules and the single-file fallback |
| `npm run check` | Runs the type check, tests, and production build used by CI |

## Deploy to Screeps

The build produces two deployment formats. Read and edit the TypeScript in [`src/`](src/).

| Format | Build output | What appears in the Screeps Script panel |
| --- | --- | --- |
| Modular | `dist/modules/*.js` | A short `main` plus named files such as `kernel_SpawnManager`, `kernel_DefenseManager`, `kernel_LabManager`, and `roles_hauler` |
| Single-file fallback | `dist/main.js` | One `main` containing the compiled bot |

**Steam.** From an empty test branch in the Script panel, choose **Open local folder** and copy all the `.js` files **inside** `dist/modules/` into that folder as one flat set. Use the same branch in the simulator to verify startup. For the fallback, copy only `dist/main.js` to its own clean branch.

**API.** Copy [`screeps.json.example`](screeps.json.example) to `screeps.json` and set your token and branch. `npm run push -- preview` builds, tests, and uploads the module set to the example `preview` branch. Add `--single` to upload the fallback. Both local credential files are Git-ignored.

See the [operations guide](docs/OPERATIONS.md) for branch selection and checks.

## Source guide

| Start here | What you’ll find |
| --- | --- |
| [`src/main.ts`](src/main.ts) | Tick entry point, runtime setup, and telemetry |
| [`src/config.ts`](src/config.ts) | Room-level thresholds, energy reserves, spawn limits, and rampart targets |
| [`src/kernel/`](src/kernel/) | Empire and room managers, spawn queue, construction, links, labs, defense, and remotes |
| [`src/roles/`](src/roles/) | Creep decisions for harvesting, hauling, building, upgrading, and expansion |
| [`src/utils/`](src/utils/) | Movement, body generation, CPU profiler, and console telemetry |
| [`test/`](test/) | Mock-engine tests for recovery, room exits, construction, labs, and remote hauling |

Shared room snapshots keep room managers and creep roles looking at the same structures and energy reservations during a tick. Paths and route estimates are cached in heap and rebuilt after global resets. Persistent room statistics use RawMemory segment 90. [Read the architecture guide](docs/ARCHITECTURE.md).

## Console commands

| Command | Use it to |
| --- | --- |
| `stats(10)` | Check recent telemetry for all owned rooms |
| `stats("W1N1", 10)` | Inspect storage, construction, spawning, defense, and remote income in one room |
| `labs("W1N1")` | See the current lab blocker, reaction, inputs, and base mineral stock |
| `scoutClaims()` | List ranked expansion candidates from recent scouting |
| `claimRoom()` | See the current expansion target |
| `cpu()` | Find the most expensive parts of the tick |
| `hud(true)` | Enable the room overlay |

Replace `W1N1` with your room name. To start an expansion, use `claimRoom("W1N1")` with the chosen target. Use `claimRoom(null)` to clear it.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| **Terminal progress is flat** | Terminal work starts at **20,000** stored energy and pauses below **15,000**. Check whether storage has recovered to the start threshold. |
| **Ramparts hover near 5,000 hits** | **5,000** is the emergency threshold. With enough reserve, the bot reinforces toward **25,000** on core ramparts and **15,000** on perimeter ramparts. Higher room-level targets apply with a surplus and no priority construction project. |
| **Labs are idle** | Run `labs("W1N1")`. New lab sites need a built terminal and **35,000** stored energy. Reactions need three correctly positioned labs and two compatible stocked reagents. |
| **Remote mining looks expensive** | Compare `remote in` with `remote net after spawns` in `stats()`. Use several windows so one expensive replacement does not dominate the comparison. |

## Project resources

- [Architecture](docs/ARCHITECTURE.md) describes scheduling, state, and module boundaries.
- [Operations](docs/OPERATIONS.md) covers deployment and in-game checks.
- [Contributing](CONTRIBUTING.md) explains how to add and verify a bot change.
- [Changelog](CHANGELOG.md) lists the deployment and build changes.
- The [original colony-upgrades archive](https://github.com/SnowmanGnarly/SCREEPS/raw/f4fe5bfd2cb47dffe3d91b9551d9aa27db2fed49/screeps-colony-upgrades.zip) contains the earlier development Git history.
