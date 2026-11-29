# SCREEPS

[![CI](https://github.com/SnowmanGnarly/SCREEPS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/SnowmanGnarly/SCREEPS/actions/workflows/ci.yml)

A modular TypeScript bot for [Screeps: World](https://screeps.com/a/) that runs a colony from its first spawn through remote mining, expansion, and late-game industry.

[Quick start](#quick-start) · [Architecture](docs/ARCHITECTURE.md) · [Operations](docs/OPERATIONS.md) · [Contributing](CONTRIBUTING.md)

## What the bot manages

| Area | Behavior |
| --- | --- |
| Colony economy | Recovers after losing workers, sizes creep bodies to available energy, and budgets terminal and lab construction. |
| Remote mining | Scouts nearby rooms, reserves controllers, and sizes hauling from terrain and measured return times. |
| Defense | Coordinates tower actions, reinforces ramparts in stages, and can activate safe mode when a room is threatened. |
| Industry | Routes energy through links, balances terminals, shares minerals, runs lab reactions, and handles factory and power-spawn tasks. |
| Observability | Shows room status in a HUD and records CPU, spawn waits, construction, reactions, and remote income. |

## Quick start

Install **Node.js 24** and **npm**, then run:

```sh
git clone https://github.com/SnowmanGnarly/SCREEPS.git
cd SCREEPS
npm ci
npm run check
```

`npm run check` type-checks the project, runs the mock-engine tests, and builds `dist/main.js`. The TypeScript in [`src/`](src/) is the source to read and edit. The generated bundle is the file Screeps runs.

See [Operations](docs/OPERATIONS.md) for Steam sync, API upload, and in-game diagnostics.

## Console commands

| Command | What it shows |
| --- | --- |
| `stats(10)` | Recent economy, defense, and CPU telemetry for all owned rooms |
| `stats("W1N1", 10)` | Telemetry for one room |
| `labs("W1N1")` | Lab status, loaded inputs, and available base minerals |
| `scoutClaims()` | Ranked expansion candidates from recent scouting |
| `cpu()` | CPU cost by subsystem |
| `hud(true)` | Turns on the room overlay |

The [original colony-upgrades archive](https://github.com/SnowmanGnarly/SCREEPS/raw/f4fe5bfd2cb47dffe3d91b9551d9aa27db2fed49/screeps-colony-upgrades.zip) includes the development Git history.
