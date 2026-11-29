# Architecture

SCREEPS runs one coordinated tick across the empire. Room managers and creep roles share the same room data during that tick, and the HUD and telemetry report the results. The diagrams below adapt the [GitDiagram dependency map](https://gitdiagram.com/snowmangnarly/screeps) to show scheduling, room decisions, and resource flow.

## Tick runtime

```mermaid
sequenceDiagram
    participant World as Screeps World
    participant Tick as Tick entry
    participant Empire as Empire coordinator
    participant Room as Room manager
    World->>Tick: Run tick
    Tick->>Tick: Load memory and fold prior events
    Tick->>Empire: Run empire
    Empire->>Empire: Update intel and expansion
    Empire->>Empire: Run market, then terminals
    loop Each owned room
        Empire->>Room: Run room systems
    end
    Empire->>Empire: Run creep roles
    Empire-->>Tick: Finish room and creep work
    Tick->>Tick: Draw HUD and record telemetry
```

The tick and console entry points are [`main.ts`](../src/main.ts) and [`console.ts`](../src/utils/console.ts). [`EmpireManager.ts`](../src/kernel/EmpireManager.ts) runs empire-wide work and dispatches room and creep logic. [`hud.ts`](../src/utils/hud.ts), [`profiler.ts`](../src/utils/profiler.ts), and [`telemetry.ts`](../src/utils/telemetry.ts) provide the in-game diagnostics.

## Colony management

```mermaid
flowchart TD
    Room["Room manager"] --> Defense["Defense and links"]
    Room --> Spawn["Spawn queue"]
    Room --> Build["Construction"]
    Defense --> State["Room snapshot"]
    Spawn --> State
    Build --> State
    Spawn --> Bodies["Creep body builder"]
    Build --> Plans["Layout and fortification plans"]
```

[`RoomManager.ts`](../src/kernel/RoomManager.ts) runs defense, links, labs, endgame structures, remote selection, spawning, and construction in that order. Each step has its own error guard.

| Responsibility | Source |
| --- | --- |
| Classify structures and reserve energy pickups and deliveries | [`roomState.ts`](../src/kernel/roomState.ts) |
| Prioritize spawn demand and size affordable bodies | [`SpawnManager.ts`](../src/kernel/SpawnManager.ts), [`bodyBuilder.ts`](../src/utils/bodyBuilder.ts) |
| Select placements, roads, and exit fortifications | [`ConstructionManager.ts`](../src/kernel/ConstructionManager.ts), [`layout.ts`](../src/kernel/layout.ts), [`RoadPlanner.ts`](../src/kernel/RoadPlanner.ts), [`FortifyPlanner.ts`](../src/kernel/FortifyPlanner.ts) |
| Maintain defenses and transfer energy through links | [`DefenseManager.ts`](../src/kernel/DefenseManager.ts), [`LinkManager.ts`](../src/kernel/LinkManager.ts) |
| Index creeps by home room and expose common role behavior | [`creepIndex.ts`](../src/kernel/creepIndex.ts), [`src/roles/`](../src/roles/), [`common.ts`](../src/roles/common.ts) |

## Empire logistics

```mermaid
flowchart TD
    Intel["Room intel"] --> Remote["Remote mining"]
    Intel --> Expansion["Expansion planning"]
    Market["Market"] -->|shares action limit| Terminal["Terminal logistics"]
    Remote --> Haulers["Hauling roles"]
    Terminal -->|shares minerals| Labs["Labs and industry"]
    Labs -->|requests deliveries| Haulers
```

[`IntelManager.ts`](../src/kernel/IntelManager.ts) supplies the observations used by [remote selection](../src/kernel/RemoteManager.ts), [expansion](../src/kernel/ExpansionManager.ts), and [movement](../src/utils/movement.ts). [`remoteHauling.ts`](../src/kernel/remoteHauling.ts) estimates travel and measures loaded returns.

[`MarketManager.ts`](../src/kernel/MarketManager.ts) runs before [`TerminalManager.ts`](../src/kernel/TerminalManager.ts), and both respect the same per-tick terminal action claim. [`labLayout.ts`](../src/kernel/labLayout.ts) selects lab positions, [`labPlan.ts`](../src/kernel/labPlan.ts) chooses recipes and boost assignments, and [`LabManager.ts`](../src/kernel/LabManager.ts) runs reactions and coordinates reagent hauling. [`EndgameManager.ts`](../src/kernel/EndgameManager.ts) plans factory and power-spawn work.

## Runtime state

| Lifetime | What lives there |
| --- | --- |
| **One tick** | Room snapshots, energy claims, and terminal action claims |
| **One global** | Paths, cost matrices, route measurements, and plans that rebuild after a global reset |
| **Persistent** | Role, home room, targets, and room intel in `Memory`. Rolling statistics live in RawMemory segment 90. |

Energy thresholds, spawn limits, and fortification targets are in [`config.ts`](../src/config.ts). Behavior changes can be exercised with the [mock-engine tests](../test/) using `npm run check`.

## Deployment modules

The modular build writes a short `main` and flat JavaScript modules under `dist/modules/`. The generated module loader caches exports and handles circular dependencies among the bot's managers without creating circular native Screeps requires. Rollup builds the same TypeScript source into the single-file fallback at `dist/main.js`. [See deployment instructions](OPERATIONS.md).
