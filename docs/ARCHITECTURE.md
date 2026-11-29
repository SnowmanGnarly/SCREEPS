# Architecture

The tick starts in [`src/main.ts`](../src/main.ts). The empire manager updates scouts, expansion, the market, and terminal transfers before running room managers and creeps.

```mermaid
flowchart TD
    Tick["Tick loop"] --> Empire["Empire manager"]
    Tick --> Observability["HUD and telemetry"]
    Empire --> Shared["Intel, expansion, market and terminals"]
    Empire --> Managers["Room managers"]
    Empire --> Roles["Creep roles"]
    Managers --> Snapshot["Room snapshots and energy claims"]
    Snapshot --> Roles
```

| Code | Responsibility |
| --- | --- |
| [`src/config.ts`](../src/config.ts) | Energy thresholds, spawn limits, rampart targets, and industry settings |
| [`EmpireManager.ts`](../src/kernel/EmpireManager.ts) | Empire-wide scheduling and fault isolation between rooms and creeps |
| [`RoomManager.ts`](../src/kernel/RoomManager.ts) | Defense, links, labs, endgame structures, remotes, spawning, and construction |
| [`roomState.ts`](../src/kernel/roomState.ts) | One room snapshot per tick, energy reservations, and construction funding |
| [`src/roles/`](../src/roles/) | Creep behavior, from harvesting and hauling to expansion |
| [`remoteHauling.ts`](../src/kernel/remoteHauling.ts) | Cached route estimates and measured loaded returns |
| [`labLayout.ts`](../src/kernel/labLayout.ts), [`labPlan.ts`](../src/kernel/labPlan.ts), [`LabManager.ts`](../src/kernel/LabManager.ts) | Lab placement, recipe selection, and reaction and hauling coordination |
| [`telemetry.ts`](../src/utils/telemetry.ts) | Rolling room statistics in RawMemory segment 90 |

## Runtime state

- **Per tick.** Managers and roles share room snapshots and claim pickups and deliveries as they choose targets. The market runs before terminal balancing so both can honor the same terminal action claim.
- **Per global.** Paths, cost matrices, route measurements, and planning caches live in heap and rebuild after a global reset.
- **Persistent.** Screeps `Memory` holds small records such as role, home room, target IDs, and intel. Rolling telemetry lives in a separate RawMemory segment.

For changes to creep decisions or room policies, extend the [mock-engine tests](../test/) and run `npm run check`.

## Deployment modules

TypeScript compiles to flat, readable JavaScript modules. Screeps loads each compiled module as an initializer. The small module loader caches its exports and handles the circular dependencies among the bot's managers without creating circular native Screeps requires. The separate Rollup single-file output uses the same TypeScript source.
