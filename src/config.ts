// Central tunables. Changing these needs a rebuild; runtime toggles live in Memory.settings.

export const CONFIG = {
  /**
   * Reuse last tick's parsed Memory object instead of re-running JSON.parse each tick.
   * Big CPU saver. Caveat: edits made in the in-game Memory panel can be overwritten —
   * use the console (Memory.x = y) instead, or set this to false while debugging Memory.
   */
  memoryParseCache: true,

  hud: {
    enabled: true,
    /** How many of the most expensive subsystems to list on the HUD. */
    topSubsystems: 4,
    /** How many upcoming spawn requests to show. */
    queuePreview: 4,
  },

  cpu: {
    /** Print a profiler table to the console every N ticks (0 = never). */
    reportInterval: 100,
    report: true,
    /** Smoothing for rolling averages (higher = reacts faster). */
    emaAlpha: 0.05,
    /** Spend a full 10k bucket on a pixel. Off by default: the bucket funds CPU bursts. */
    generatePixels: false,
  },

  /** Identical errors are printed at most once per this many ticks. */
  errorThrottleTicks: 50,

  /**
   * Per-room telemetry in a RawMemory segment (never Memory): counters over windows of
   * windowTicks, the last `history` windows kept. Console: stats().
   */
  telemetry: {
    enabled: true,
    segment: 90,
    windowTicks: 100,
    history: 24,
  },

  /** Static room data (source/controller/mineral ids) is re-scanned this often. */
  roomCacheRefreshTicks: 1500,

  spawn: {
    /** Extra lead time (travel) on top of spawn time before a dying creep stops counting. */
    prespawnTicks: 30,
    /** Print a line to the console for every creep spawned. */
    logSpawns: true,
    /**
     * The top request waits at most this long for full-capacity energy, then spawns the biggest
     * body affordable right now (guards against extensions nobody can reach or fill).
     */
    maxWaitTicks: 200,
  },

  economy: {
    /** Harvesters per source while mining is mobile (no container yet). */
    mobileHarvestersPerSource: 2,
    /** Max harvesters per source once a container exists (until 5 WORK). */
    staticHarvestersPerSource: 2,
    maxHaulers: 4,
    maxUpgraders: 4,
    maxBuilders: 3,
    /** Builder body cap ([WORK, CARRY, MOVE] units) while storage is below storage.surplus. */
    lowStorageBuilderRepeats: 3,
    /** Upgraders at RCL 1, where the only goal is reaching RCL 2. */
    rcl1Upgraders: 2,
    /** Container energy summed over all source containers that adds a hauler. */
    haulerBacklog: 1500,
    /** Energy stored in containers + storage that adds an upgrader. */
    upgraderSurplus: 2000,
    /** Build progress remaining per extra builder. */
    buildPerBuilder: 5000,
    /** Ignore dropped piles smaller than this. */
    pickupMin: 50,
    /** Don't walk to a container/storage holding less than this (unclaimed). */
    withdrawMin: 50,
    /** Haulers refill towers below this fraction of capacity. */
    towerRefillBelow: 0.8,
    /** Builders repair structures below this fraction of hitsMax... */
    repairBelow: 0.5,
    /** ...and keep repairing the same target until this fraction. */
    repairUntil: 0.95,
    /** Roads in the room before haulers switch from 1:1 to 2:1 CARRY:MOVE. */
    roadsForRoadHaulers: 10,
  },

  construction: {
    /** Re-evaluate construction every N ticks (also on RCL change / global reset). */
    intervalTicks: 50,
    /** Cap on our open construction sites per room. */
    maxSitesPerRoom: 10,
    sourceContainersAtRcl: 1,
    controllerContainerAtRcl: 2,
    /** Below RCL 4, keep the nearest free hub slot empty so the storage can go next to the spawn. */
    reserveStorageSlot: true,
  },

  /** RCL 4+ central storage economy. */
  storage: {
    /** Below this, non-essential repairs pause and upgrading drops to one small upgrader. */
    reserveFloor: 10000,
    /** Above this, upgraders scale up (bodies to full size, +1 upgrader)... */
    surplus: 30000,
    /** Terminal projects resume at this amount and pause at the project stop floor. */
    terminalBuildStart: 20_000,
    terminalBuildStop: 15_000,
    /** One small builder and limited upgrading while funding a terminal or lab. */
    projectBuilderRepeats: 2,
    projectUpgradeInterval: 3,
    projectDowngradeGuard: 5_000,
    /** ...plus one more upgrader per this much energy above the surplus line. */
    surplusStep: 30000,
    /** Upgrader body repeats ([WORK, WORK, MOVE] units) below the floor / between floor and surplus. */
    lowUpgraderRepeats: 1,
    midUpgraderRepeats: 3,
    /** Extra hauler per room once storage exists, for storage → spawn/extension/tower refills. */
    fillerHaulers: 1,
    /** Haulers top up the controller container before storage while it is below this fraction. */
    controllerContainerRefillBelow: 0.5,
  },

  defense: {
    /** Player names never treated as hostile. */
    allies: [] as readonly string[],
    /** Towers keep this fraction of capacity for combat; they only repair above it. */
    towerRepairReserve: 0.5,
    /** Ramparts below this are repaired even on a low storage reserve (fresh ramparts decay fast). */
    rampartEmergencyHits: 5_000,
    /** Intermediate targets while storage is below surplus. */
    rampartCoreBaseline: 25_000,
    rampartBarrierBaseline: 15_000,
    /** One elective reinforcement action every N ticks per room. Decay repairs are immediate. */
    rampartBaselineInterval: 10,
    fortifyInterval: 5,
    /** Wall/rampart hit targets by RCL that towers reinforce up to when reserves allow. */
    fortifyTargets: {
      1: 0,
      2: 10_000,
      3: 30_000,
      4: 100_000,
      5: 300_000,
      6: 1_000_000,
      7: 3_000_000,
      8: 10_000_000,
    } as Readonly<Record<number, number>>,
    /** A dangerous hostile within this range of a spawn, storage or tower counts as a breach. */
    breachRange: 3,
    /** Allow automatic safe mode. */
    safeMode: true,
    /** Game.notify (email) when safe mode is activated. */
    notifyOnSafeMode: true,
    /**
     * Defenders (Phase 7) spawn when armed hostiles are in an owned room and the towers' net damage
     * (after enemy healing) can't kill them within this many ticks — or can't hurt them at all.
     */
    defenderThreshold: 15,
    /** At most this many defenders per room. */
    maxDefenders: 3,
    /** Wall off the room's exits (walls on the exit line, rampart gates where we walk). */
    fortifyExits: true,
    /** Exit fortifications from this RCL. */
    fortifyFromRcl: 5,
    /** Open wall/rampart construction sites for the exit line at once. */
    fortifyMaxSites: 3,
    /** No new exit-fortification sites (and no exit-wall reinforcing) while storage is below this. */
    fortifyMinStorage: 30_000,
    /**
     * Hit targets for exit walls and gates by RCL — far below fortifyTargets: an exit line is
     * ~100 tiles, and reinforcing it to the core targets would cost hundreds of thousands of energy.
     */
    exitFortifyTargets: {
      5: 30_000,
      6: 100_000,
      7: 300_000,
      8: 1_000_000,
    } as Readonly<Record<number, number>>,
  },

  intel: {
    /** Owned rooms at this RCL and up send scouts. */
    scoutFromRcl: 2,
    /** Rooms within two exits provide expansion options without expanding the remote mining radius. */
    scoutRange: 2,
    /** Intel older than this is re-scouted. */
    staleTicks: 5000,
    /** Cap on how long armed hostiles keep a room avoided. */
    avoidTicks: 1500,
    /** How long an invader core keeps a room avoided (refreshed while still seen). */
    coreAvoidTicks: 5000,
    /** Invader cores are looked for at most this often per visible room. */
    coreScanTicks: 10,
    /** Rooms not seen for this long are dropped from Memory.rooms. */
    forgetAfter: 100_000,
  },

  remote: {
    /** Owned rooms at this RCL (with built storage) mine adjacent rooms. */
    fromRcl: 4,
    maxRemotesPerRoom: 2,
    maxHaulersPerRemote: 3,
    /** Spawn a reserver when the reservation has fewer ticks left than this. */
    reserveRenewBelow: 2000,
    /** Extra lead for remote creeps' replacements (travel to the remote). */
    prespawnTicks: 80,
    /** Assumed storage → source path length before the remote room has been seen. */
    defaultDistance: 60,
    /** Allow time for the pickup, delivery, and occasional waiting for a load. */
    haulerTurnaroundTicks: 20,
    /** Remote selection is re-evaluated this often. */
    refreshTicks: 100,
    /** Remote harvesters repair their container below this fraction of hitsMax. */
    containerRepairBelow: 0.8,
  },

  /** RCL 5+ link network. */
  links: {
    fromRcl: 5,
    /** The controller link is refilled when it holds less than this. */
    controllerLow: 400,
    /** A link only sends once it holds at least this much. */
    sendMin: 400,
    /**
     * No link within 2 of storage (old-bot layouts): the nearest unassigned link within this range
     * of storage acts as the hub link, so source links can still empty into it.
     */
    hubFallbackRange: 8,
  },

  /** Terminal energy balancing between owned rooms. */
  terminal: {
    /** Energy haulers keep stocked in a terminal while the room's storage is healthy... */
    energyTarget: 20_000,
    /** ...which means storage at or above this. */
    stockWhenStorageAbove: 30_000,
    /** Rooms with more than this in storage send energy... */
    donorAbove: 50_000,
    /** ...to owned rooms with less than this (their haulers move it out of the terminal). */
    receiverBelow: 20_000,
    /** Energy per terminal.send. */
    sendAmount: 10_000,
    /** Sends smaller than this aren't worth the cooldown (also a receiver's minimum free space). */
    minSend: 1_000,
    /**
     * Haulers only drain a stocked terminal once it holds this much above energyTarget (and then
     * only down to the target), so stocking and draining can never ping-pong the same load.
     */
    drainDeadband: 5_000,
    /** Balancing runs every N ticks (terminal cooldown is 10). */
    intervalTicks: 10,
    /** Ship surplus base minerals (U H O K L Z X) between owned rooms for their labs. */
    shareMinerals: true,
    /** A room shares a base mineral only while its terminal + storage hold more than this... */
    mineralShareAbove: 10_000,
    /** ...with owned RCL 6+ lab rooms (terminal, 3+ labs) holding less than this. */
    mineralShareTarget: 5_000,
    /**
     * Share sends are this size (clamped to the donor's surplus; below shareBatchMin nothing is sent).
     * Invariant: shareBatchMax ≤ mineralShareAbove − mineralShareTarget, so a recipient topped up
     * from below the target can never cross mineralShareAbove and ship the same mineral back.
     */
    shareBatchMin: 3_000,
    shareBatchMax: 5_000,
    /** Seed new lab rooms from fresh native mineral production. */
    nativeMineralReserve: 1_000,
    labSeedTarget: 1_000,
    labSeedBatch: 500,
  },

  /** RCL 6+ mineral mining. */
  minerals: {
    fromRcl: 6,
    /** Stop mining once terminal + storage hold this much of the room's mineral. */
    reserve: 30_000,
    /** Only mine while the terminal or storage has at least this much free space. */
    minFreeSpace: 5_000,
    /**
     * A mineral harvester (a ~2k-energy body) is only spawned while storage holds at least this
     * much energy: minerals never compete with an economy that is running on empty.
     */
    minStorageEnergy: 20_000,
  },

  roads: {
    fromRcl: 3,
    /** Road construction sites open at once per room. */
    maxActiveSites: 3,
    /** The road plan (heap) is recomputed this often, or when structures change. */
    replanTicks: 1000,
  },

  ramparts: {
    /** Ramparts over spawns, storage, terminal and towers from this RCL. */
    fromRcl: 4,
  },

  /** Selling each room's surplus mineral on the in-game market (never buys, never sells energy). */
  market: {
    enabled: true,
    /**
     * Runs every N ticks (a multiple of terminal.intervalTicks)... It runs right before terminal
     * balancing on the same tick: a deal marks the terminal used, so balancing skips that donor
     * this run — otherwise a donor that sends every run would always be on cooldown here.
     */
    intervalTicks: 20,
    /** ...at this offset (0 = on terminal-balancing ticks, see above). */
    tickOffset: 0,
    /** Sell in batches of this size once stock ≥ minerals.reserve + batch. */
    batch: 5_000,
    /** Terminal must hold at least this much of the resource before a deal (no micro-deals). */
    minTerminalStock: 1_000,
    /**
     * A deal's energy cost (paid by the terminal) may not take terminal energy below this. Haulers
     * restock the terminal to terminal.energyTarget afterwards.
     */
    minTerminalEnergy: 5_000,
    /** While selling is enabled, mining continues to minerals.reserve + this (0 = strict cap). */
    miningHeadroom: 20_000,
    /** Optional absolute floor per resource, in credits per unit (net of transaction cost). */
    minPrice: {} as Readonly<Partial<Record<string, number>>>,
    /** Never sell below this fraction of the resource's recent average price (no history = no sale). */
    historyFloor: 0.9,
    /** Credits per energy, to value the transaction cost when the energy price history is empty. */
    energyPriceFallback: 1,
    /** Price history (Game.market.getHistory) is cached in heap this long. */
    historyTtl: 1_000,
  },

  /** Lab reactions (RCL 6+) and upgrader boosting. */
  labs: {
    fromRcl: 6,
    /** Labs this bot places (existing old-bot labs count toward it). */
    maxLabs: 6,
    /**
     * Where reagents come from: "inRoom" = only the room's own terminal + storage; "empire" = the
     * same, but TerminalManager's mineral sharing keeps every lab room stocked with base minerals and
     * the chain planner works through multi-step products (targets below).
     */
    reagentSource: "empire" as "inRoom" | "empire",
    /**
     * Chain planner stock targets (terminal + storage + labs), final products first. Intermediates
     * (G, ZK, UL, GH, OH, …) are made on the way when a target needs them.
     */
    targets: {
      XGH2O: 3_000,
      GH2O: 3_000,
      GH: 3_000,
      XUH2O: 3_000,
      UH2O: 3_000,
      UH: 3_000,
      XKHO2: 3_000,
      KHO2: 3_000,
      KO: 3_000,
      OH: 3_000,
    } as Readonly<Record<string, number>>,
    /** Defender boosts by body part, best first (only while defenders are requested or alive). */
    combatBoosts: {
      attack: ["XUH2O", "UH2O", "UH"],
      ranged: ["XKHO2", "KHO2", "KO"],
      tough: ["XGHO2", "GHO2", "GO"],
    } as Readonly<Record<"attack" | "ranged" | "tough", readonly string[]>>,
    /** Products in priority order: the first whose two reagents are both stocked is produced. */
    products: ["UH", "OH", "KH", "LH", "ZH", "GH"] as readonly string[],
    /** Stop producing (and stop refilling inputs) once terminal + storage hold this much. */
    productTarget: 3_000,
    /** Each reagent must have at least this much in terminal + storage to start a product. */
    minReagent: 100,
    /** Haulers top input labs up to this... */
    inputFill: 1_500,
    /** ...and empty reaction labs once they hold this much product. */
    outputEmptyAt: 1_000,
    /** Spend boost compounds on newly spawned upgraders. */
    boostUpgraders: true,
    /** Upgrade boosts, best first. */
    upgradeBoosts: ["XGH2O", "GH2O", "GH"] as readonly string[],
    /** Only boost creeps with more than this many ticks to live. */
    boostMinTicksToLive: 1_200,
    /**
     * Start funding labs once a terminal is online and storage has recovered. Each lab costs 50k
     * energy, so the construction budget funds one at a time.
     */
    buildMinStorage: 35_000,
    /** Work one lab at a time and let storage recover before starting the next one. */
    buildStopStorage: 25_000,
  },

  /** RCL 8 observer intel sweep. */
  observer: {
    fromRcl: 8,
    /**
     * Rooms within this linear distance of the observer's room are swept. Each swept room keeps a
     * Memory.rooms entry (~50 B; (2r+1)² − 1 rooms: 120 at 5, 440 at 10), serialized every tick.
     */
    range: 5,
    /** A room isn't observed again within this many ticks (intel staleness uses intel.staleTicks). */
    minRevisitTicks: 50,
  },

  /** RCL 7–8 endgame structures: factory (mineral compression) and power spawn. */
  endgame: {
    /** Factory (RCL 7+) / power spawn (RCL 8) sites only while storage energy is at least this. */
    siteMinStorage: 60_000,
    /** The factory only produces while storage energy is at least this. */
    factoryMinStorage: 50_000,
    /** processPower() only while storage energy is at least this. */
    powerMinStorage: 80_000,
    /**
     * Compress a base mineral only while terminal + storage hold more than this: the band below
     * (minerals.reserve .. this) stays for the market, mineral sharing and labs.
     */
    compressAbove: 40_000,
    /** Stop compressing once terminal + storage hold this many of that bar. */
    barCap: 10_000,
  },

  expansion: {
    /** Static expansion target; console claimRoom("W1N1") overrides it. */
    targetRoom: undefined as string | undefined,
    /** Parent room needs at least this much energy in storage. */
    minStorage: 20_000,
    /** Parent must be within this many rooms by route (claimers live 600 ticks). */
    maxRouteRooms: 10,
    /** Pioneers kept alive while the new room bootstraps. */
    pioneers: 3,
    /** The new room counts as self-sustaining with its own spawn at this RCL. */
    doneAtRcl: 2,
    /** Pioneers upgrade first when the controller is this close to downgrading. */
    downgradeGuard: 3000,
  },

  movement: {
    /** Heap cost matrix for a room is rebuilt at least this often. */
    matrixTtl: 100,
    /** Ticks without moving (and no fatigue) before repathing around creeps. */
    stuckTicks: 2,
    /** PathFinder op budget per search. */
    maxOps: 4000,
    /** Ticks a creep waits before re-searching a destination blocked only by other creeps... */
    blockedBackoff: 5,
    /** ...or one that structures/terrain make unreachable (that rarely changes). */
    unreachableBackoff: 100,
    /** Draw cached paths with RoomVisual (debug). */
    visualizePaths: false,
  },
} as const;
