import { onchainTable, index } from "ponder";

export const normieOwner = onchainTable(
  "normie_owner",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    owner: t.hex().notNull(),
  }),
  (table) => ({
    ownerIdx: index().on(table.owner),
  }),
);

export const normieTransfer = onchainTable(
  "normie_transfer",
  (t) => ({
    id: t.text().primaryKey(),
    tokenId: t.bigint().notNull(),
    from: t.hex().notNull(),
    to: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    tokenBlockIdx: index().on(table.tokenId, table.blockNumber),
    blockIdx: index().on(table.blockNumber),
    toIdx: index().on(table.to),
  }),
);

export const delegation = onchainTable(
  "delegation",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    delegate: t.hex().notNull(),
  }),
  (table) => ({
    delegateIdx: index().on(table.delegate),
  }),
);

export const tokenData = onchainTable(
  "token_data",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    rawImageData: t.hex().notNull(),
    traitsHex: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
);

// Per-token canvas state. `actionPoints` is the pixels attached to the token
// (V1 reveals accumulate it, V2 ledger events set it outright). `lockedPixels`
// is the popcount of the latest overlay; `actionPoints - lockedPixels` is what
// the owner can withdraw without a forced overlay reset.
export const canvasTokenState = onchainTable(
  "canvas_token_state",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    actionPoints: t.bigint().notNull().default(0n),
    customized: t.boolean().notNull().default(false),
    delegate: t.hex().notNull(),
    delegateSetBy: t.hex().notNull(),
    latestTransformBitmap: t.hex(),
    gridSize: t.integer().notNull().default(40),
    baseCleared: t.boolean().notNull().default(false),
    migrated: t.boolean().notNull().default(false),
    lockedPixels: t.integer().notNull().default(0),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
);

// Burn commitments from both canvas generations. V1 and V2 commit ids both
// start at 0, so the primary key is `${contractVersion}-${commitId}`.
export const burnCommitment = onchainTable(
  "burn_commitment",
  (t) => ({
    id: t.text().primaryKey(),
    commitId: t.bigint().notNull(),
    contractVersion: t.integer().notNull().default(1),
    owner: t.hex().notNull(),
    // 0 and meaningless when toWallet is true.
    receiverTokenId: t.bigint().notNull(),
    // V2 wallet burn: the reward and carried pixels went to the owner's wallet, not a Normie.
    toWallet: t.boolean().notNull().default(false),
    tokenCount: t.integer().notNull(),
    transferredActionPoints: t.bigint().notNull(),
    pixelCounts: t.text(), // JSON array from commitPixelCounts()
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    revealed: t.boolean().notNull().default(false),
    totalActions: t.bigint(),
    expired: t.boolean(),
    revealBlockNumber: t.bigint(),
    revealTimestamp: t.bigint(),
    revealTxHash: t.hex(),
  }),
  (table) => ({
    commitIdx: index().on(table.contractVersion, table.commitId),
    ownerIdx: index().on(table.owner),
    receiverIdx: index().on(table.receiverTokenId),
    txHashIdx: index().on(table.txHash),
    revealedIdx: index().on(table.revealed),
  }),
);

export const burnedToken = onchainTable(
  "burned_token",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    // The burn_commitment it was burned for; null when its owner burned it without the canvas.
    commitmentId: t.text(),
    txHash: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    txHashIdx: index().on(table.txHash),
    commitmentIdx: index().on(table.commitmentId),
  }),
);

// One row per overlay version. V2 rows are keyed `${txHash}-${tokenId}`
// (`-clear` suffix for resets); `gridSize` says how to read `transformBitmap`.
export const pixelTransform = onchainTable(
  "pixel_transform",
  (t) => ({
    id: t.text().primaryKey(),
    tokenId: t.bigint().notNull(),
    transformer: t.hex().notNull(),
    changeCount: t.integer().notNull(),
    newPixelCount: t.integer().notNull(),
    transformBitmap: t.hex(),
    gridSize: t.integer().notNull().default(40),
    cleared: t.boolean().notNull().default(false),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    // Versions of a token are counted by (blockNumber, logIndex). 0 for the V1 direct writes, which have no log.
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.tokenId),
    transformerIdx: index().on(table.transformer),
    timestampIdx: index().on(table.timestamp),
  }),
);

// ──────────────────────────────────────────────
//  Pixel ledger
// ──────────────────────────────────────────────

export const pixelBalance = onchainTable(
  "pixel_balance",
  (t) => ({
    address: t.hex().primaryKey(),
    balance: t.bigint().notNull().default(0n),
    updatedBlock: t.bigint().notNull(),
  }),
  (table) => ({
    balanceIdx: index().on(table.balance),
  }),
);

export const pixelLedgerEvent = onchainTable(
  "pixel_ledger_event",
  (t) => ({
    id: t.text().primaryKey(),
    kind: t.text().notNull(), // "move" | "attached"
    from: t.hex(),
    to: t.hex(),
    tokenId: t.bigint(),
    amount: t.bigint().notNull(),
    newAttached: t.bigint(),
    reason: t.text(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    fromIdx: index().on(table.from),
    toIdx: index().on(table.to),
    tokenIdx: index().on(table.tokenId),
    blockIdx: index().on(table.blockNumber),
  }),
);

export const pixelSupply = onchainTable(
  "pixel_supply",
  (t) => ({
    id: t.text().primaryKey(),
    totalWallet: t.bigint().notNull().default(0n),
    totalAttached: t.bigint().notNull().default(0n),
    totalMigrated: t.integer().notNull().default(0),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
);

// ──────────────────────────────────────────────
//  Revenue share
// ──────────────────────────────────────────────

export const revshareEpoch = onchainTable(
  "revshare_epoch",
  (t) => ({
    epochId: t.bigint().primaryKey(),
    root: t.hex().notNull(),
    amount: t.bigint().notNull(),
    claimed: t.bigint().notNull().default(0n),
    claims: t.integer().notNull().default(0),
    fromBlock: t.bigint().notNull(),
    toBlock: t.bigint().notNull(),
    claimableAt: t.bigint().notNull(),
    sweepableAt: t.bigint().notNull(),
    configHash: t.hex().notNull(),
    dataURI: t.text().notNull(),
    status: t.text().notNull(), // "posted" | "cancelled" | "swept"
    sweptAmount: t.bigint(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    statusIdx: index().on(table.status),
  }),
);

export const revshareClaim = onchainTable(
  "revshare_claim",
  (t) => ({
    id: t.text().primaryKey(), // `${epochId}-${index}`
    epochId: t.bigint().notNull(),
    index: t.bigint().notNull(),
    account: t.hex().notNull(),
    amount: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    accountIdx: index().on(table.account),
    epochIdx: index().on(table.epochId),
  }),
);

export const revshareRelease = onchainTable("revshare_release", (t) => ({
  id: t.text().primaryKey(), // `${block}-${logIndex}`
  toPool: t.bigint().notNull(),
  toTeam: t.bigint().notNull(),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
  txHash: t.hex().notNull(),
}));

export const revshareStats = onchainTable("revshare_stats", (t) => ({
  id: t.text().primaryKey(),
  // Epochs ever posted, cancelled ones included: the length of /revshare/epochs. allocatedWei leaves cancelled ones out.
  epochs: t.integer().notNull().default(0),
  allocatedWei: t.bigint().notNull().default(0n),
  claimedWei: t.bigint().notNull().default(0n),
  sweptWei: t.bigint().notNull().default(0n),
  royaltiesToPoolWei: t.bigint().notNull().default(0n),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
}));

// ──────────────────────────────────────────────
//  Pixel market
// ──────────────────────────────────────────────

export const marketListing = onchainTable(
  "market_listing",
  (t) => ({
    listingId: t.bigint().primaryKey(),
    seller: t.hex().notNull(),
    pricePerPixel: t.bigint().notNull(),
    amount: t.integer().notNull(),
    remaining: t.integer().notNull(),
    partialFill: t.boolean().notNull(),
    expiry: t.bigint().notNull(),
    status: t.text().notNull(), // "active" | "filled" | "cancelled"
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    updatedBlockNumber: t.bigint().notNull(),
    updatedTimestamp: t.bigint().notNull(),
    updatedTxHash: t.hex().notNull(),
  }),
  (table) => ({
    sellerIdx: index().on(table.seller),
    statusIdx: index().on(table.status),
    priceIdx: index().on(table.pricePerPixel),
  }),
);

export const marketFill = onchainTable(
  "market_fill",
  (t) => ({
    id: t.text().primaryKey(),
    listingId: t.bigint().notNull(),
    buyer: t.hex().notNull(),
    seller: t.hex().notNull(),
    amount: t.integer().notNull(),
    pricePerPixel: t.bigint().notNull(),
    grossWei: t.bigint().notNull(),
    feeWei: t.bigint().notNull(),
    // The revenue pool's part of feeWei, at the share in force when it filled.
    revenueShareWei: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    listingIdx: index().on(table.listingId),
    buyerIdx: index().on(table.buyer),
    sellerIdx: index().on(table.seller),
    timestampIdx: index().on(table.timestamp),
  }),
);

export const marketStats = onchainTable(
  "market_stats",
  (t) => ({
    id: t.text().primaryKey(),
    volumeWei: t.bigint().notNull().default(0n),
    feesWei: t.bigint().notNull().default(0n),
    feesCollectedWei: t.bigint().notNull().default(0n),
    // The revenue pool's half of the fees, paid to it on every fill (FeesPaid.revenueShareWei).
    feesToPoolWei: t.bigint().notNull().default(0n),
    pixelsTraded: t.bigint().notNull().default(0n),
    fills: t.integer().notNull().default(0),
    listings: t.integer().notNull().default(0),
    feeBps: t.integer().notNull().default(1000),
    revenueShareBps: t.integer().notNull().default(5000),
    paused: t.boolean().notNull().default(true),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
);

// Pixels spent on canvas services (enlargement, blank canvas).
export const canvasSinkEvent = onchainTable(
  "canvas_sink_event",
  (t) => ({
    id: t.text().primaryKey(),
    tokenId: t.bigint().notNull(),
    kind: t.text().notNull(), // "enlarge" | "clearBase"
    fromSize: t.integer(),
    toSize: t.integer(),
    cost: t.bigint().notNull(),
    source: t.text().notNull(), // "wallet" | "attached"
    by: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.tokenId),
    kindIdx: index().on(table.kind),
    blockIdx: index().on(table.blockNumber),
  }),
);

// ──────────────────────────────────────────────
//  NormiesZombie
// ──────────────────────────────────────────────

export const zombiePoolItem = onchainTable(
  "zombie_pool_item",
  (t) => ({
    poolIndex: t.bigint().primaryKey(),
    bitmap: t.hex().notNull(),
    attributesJson: t.text().notNull(),
    bitmapPointer: t.hex(),
    attributesPointer: t.hex(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
);

export const zombieTokenState = onchainTable(
  "zombie_token_state",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    isZombie: t.boolean().notNull().default(false),
    poolIndex: t.bigint(),
    bitmap: t.hex(),
    attributesJson: t.text(),
    qualifyingWallet: t.hex(),
    commitId: t.bigint(),
    blockNumber: t.bigint(),
    timestamp: t.bigint(),
    txHash: t.hex(),
  }),
  (table) => ({
    poolIdx: index().on(table.poolIndex),
    walletIdx: index().on(table.qualifyingWallet),
    commitIdx: index().on(table.commitId),
  }),
);

export const zombieCommitment = onchainTable(
  "zombie_commitment",
  (t) => ({
    commitId: t.bigint().primaryKey(),
    qualifyingWallet: t.hex().notNull(),
    tokenId: t.bigint().notNull(),
    index: t.bigint().notNull(),
    committer: t.hex().notNull(),
    committedOwner: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    revealed: t.boolean().notNull().default(false),
    cancelled: t.boolean().notNull().default(false),
    poolIndex: t.bigint(),
    revealBlockNumber: t.bigint(),
    revealTimestamp: t.bigint(),
    revealTxHash: t.hex(),
    cancelBlockNumber: t.bigint(),
    cancelTimestamp: t.bigint(),
    cancelTxHash: t.hex(),
  }),
  (table) => ({
    walletIdx: index().on(table.qualifyingWallet),
    tokenIdx: index().on(table.tokenId),
    txHashIdx: index().on(table.txHash),
  }),
);

export const zombieConfig = onchainTable(
  "zombie_config",
  (t) => ({
    id: t.text().primaryKey(),
    paused: t.boolean().notNull().default(true),
    merkleRoot: t.hex(),
    seedBlock: t.bigint(),
    seed: t.hex(),
    seedLocked: t.boolean().notNull().default(false),
    poolSize: t.integer().notNull().default(0),
    poolSealed: t.boolean().notNull().default(false),
    blockNumber: t.bigint(),
    timestamp: t.bigint(),
    txHash: t.hex(),
  }),
);

// ──────────────────────────────────────────────
//  NormiesLegendaryCanvas
// ──────────────────────────────────────────────

export const legendaryCanvasTrait = onchainTable(
  "legendary_canvas_trait",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    isLegendary: t.boolean().notNull().default(false),
    artistName: t.text(),
    operator: t.hex(),
    blockNumber: t.bigint(),
    timestamp: t.bigint(),
    txHash: t.hex(),
  }),
  (table) => ({
    activeIdx: index().on(table.isLegendary),
    operatorIdx: index().on(table.operator),
  }),
);

export const legendaryCanvasTraitEvent = onchainTable(
  "legendary_canvas_trait_event",
  (t) => ({
    id: t.text().primaryKey(),
    tokenId: t.bigint().notNull(),
    isLegendary: t.boolean().notNull().default(false),
    artistName: t.text(),
    operator: t.hex(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    tokenBlockIdx: index().on(table.tokenId, table.blockNumber),
    blockIdx: index().on(table.blockNumber),
    activeIdx: index().on(table.isLegendary),
  }),
);

// ──────────────────────────────────────────────
//  Adapter8004 — AgentBound
//
//  One row per binding (standard × tokenContract × tokenId). PK is composite
//  so the same token across different standards/contracts can coexist; the
//  public API filters to Normies before exposing rows.
// ──────────────────────────────────────────────
export const agentBinding = onchainTable(
  "agent_binding",
  (t) => ({
    // <standard>:<tokenContract>:<tokenId>, e.g. "0:0x9eb...:93"
    id: t.text().primaryKey(),
    agentId: t.bigint().notNull(),
    standard: t.integer().notNull(),
    tokenContract: t.hex().notNull(),
    tokenId: t.bigint().notNull(),
    registeredBy: t.hex().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    agentIdIdx: index().on(table.agentId),
    tokenIdx: index().on(table.tokenContract, table.tokenId),
    registeredByIdx: index().on(table.registeredBy),
  }),
);

// ──────────────────────────────────────────────
//  Normies Arena (NormiesArenaStorage v3)
//
//  The storage contract emits every Arena event and is never replaced, so it is the only Arena contract indexed.
//  Settings that live in the replaceable logic contracts (entry price, free rounds, skin price) are not indexed:
//  each round's price arrives with RoundStarted, and each skin purchase carries its own price.
//
//  v3 has no line. A Normie is registered once; while registered it is active (state 1) or short (state 2: it sat
//  out a paid round it could not cover). Every per-Normie write emits Leveled with the new balance, level and
//  state. The only change without a per-Normie event is a paid RoundStarted, which charges every active Normie
//  that covers the price and turns the rest short; src/arena.ts applies it with one bulk update.
//
//  The retired v2 storage is indexed for history only: its rows carry source "v2" and never touch balances,
//  Normies or rounds.
// ──────────────────────────────────────────────

/** One row per round that has been sponsored or started. Mirrors NormiesArenaStorage.Round. */
export const arenaRound = onchainTable(
  "arena_round",
  (t) => ({
    round: t.integer().primaryKey(),
    // Sponsorship, including pools rolled in from the round before and pools moved from v2.
    sponsorship: t.bigint().notNull().default(0n),
    // Entry fees: players x price, charged at the start of a paid round.
    fees: t.bigint().notNull().default(0n),
    // Pixels of the pool not yet credited, rolled or released.
    unpaid: t.bigint().notNull().default(0n),
    // Pixels credited from the pool: prizes plus refunds. RoundEnded / RoundCancelled confirm the total.
    paid: t.bigint().notNull().default(0n),
    prizes: t.bigint().notNull().default(0n),
    refunds: t.bigint().notNull().default(0n),
    // Distinct Normies credited a prize / a refund.
    winners: t.integer().notNull().default(0),
    refundees: t.integer().notNull().default(0),
    // Unpaid pool that rolled to the next round when this one ended or was cancelled, and pool rolled in.
    rolled: t.bigint().notNull().default(0n),
    rolledIn: t.bigint().notNull().default(0n),
    // Sponsorship moved from the v2 storage at the cutover.
    migrated: t.bigint().notNull().default(0n),
    started: t.boolean().notNull().default(false),
    ended: t.boolean().notNull().default(false),
    cancelled: t.boolean().notNull().default(false),
    // Null until the round starts.
    price: t.bigint(),
    free: t.boolean(),
    // C after this round started (the sum of every started round's price).
    cumulative: t.bigint(),
    players: t.integer().notNull().default(0),
    startedAt: t.bigint(),
    startedBlock: t.bigint(),
    startedTxHash: t.hex(),
    // Ended or cancelled.
    endedAt: t.bigint(),
    endedTxHash: t.hex(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
  (table) => ({
    startedIdx: index().on(table.started),
  }),
);

/**
 * A Normie in a round: a player (played: it played the round, as fixed at RoundStarted) and/or a Normie credited
 * from the round's pool. A credit can reach a Normie that did not play, so played can be false.
 */
export const arenaRoundPlayer = onchainTable(
  "arena_round_player",
  (t) => ({
    // <round>-<tokenId>
    id: t.text().primaryKey(),
    round: t.integer().notNull(),
    tokenId: t.bigint().notNull(),
    played: t.boolean().notNull().default(false),
    // The price for a paid round, 0 for a free one or a Normie that did not play.
    charged: t.bigint().notNull().default(0n),
    // Order of its first prize credit in the round's payout calls, from 1. Null for everyone else.
    payoutOrder: t.integer(),
    prize: t.bigint(),
    refund: t.bigint(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    roundTokenIdx: index().on(table.round, table.tokenId),
    roundOrderIdx: index().on(table.round, table.payoutOrder),
    tokenIdx: index().on(table.tokenId, table.round),
  }),
);

/** A Normie's Arena state: state, balance, agent link and lifetime totals. */
export const arenaNormie = onchainTable(
  "arena_normie",
  (t) => ({
    tokenId: t.bigint().primaryKey(),
    // 0 unregistered (may hold a frozen credited balance), 1 active, 2 short, 3 cleared (burned and cleared).
    state: t.integer().notNull().default(0),
    // The storage's level: balance + C while active, the balance itself in every other state.
    level: t.bigint().notNull().default(0n),
    balance: t.bigint().notNull().default(0n),
    // The round open when it registered (0 before round 1); it plays from the next round started.
    registeredRound: t.integer(),
    agentId: t.bigint(),
    skins: t.integer().notNull().default(0),
    roundsPlayed: t.integer().notNull().default(0),
    lastRound: t.integer(),
    wins: t.integer().notNull().default(0),
    pixelsWon: t.bigint().notNull().default(0n),
    pixelsRefunded: t.bigint().notNull().default(0n),
    pixelsCharged: t.bigint().notNull().default(0n),
    // Wallet top-ups and withdrawals on v3.
    deposited: t.bigint().notNull().default(0n),
    withdrawn: t.bigint().notNull().default(0n),
    // Balance moved from the v2 storage at the cutover.
    migrated: t.bigint().notNull().default(0n),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
  }),
  (table) => ({
    stateLevelIdx: index().on(table.state, table.level),
    pixelsWonIdx: index().on(table.pixelsWon),
    winsIdx: index().on(table.wins),
    roundsIdx: index().on(table.roundsPlayed),
  }),
);

export const arenaSkinPurchase = onchainTable(
  "arena_skin_purchase",
  (t) => ({
    // <source>-<purchaseId>. v3 purchase ids continue after the v2 ones, so they never collide; the source keeps
    // them apart anyway.
    id: t.text().primaryKey(),
    source: t.text().notNull(),
    purchaseId: t.bigint().notNull(),
    tokenId: t.bigint().notNull(),
    buyer: t.hex().notNull(),
    price: t.bigint().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    purchaseIdx: index().on(table.purchaseId),
    tokenIdx: index().on(table.tokenId),
    buyerIdx: index().on(table.buyer),
  }),
);

/**
 * Arena activity log. kind: "deposit" | "withdraw" | "rescue" | "prize" | "refund" | "sponsor" |
 * "sponsorship-moved" | "sponsorship-released" | "registered" | "cleared" | "agent-linked" | "skin" |
 * "purchases-imported" | "migrated" | "round-started" | "round-ended" | "round-cancelled".
 * source: "v3", or "v2" for history rows from the retired storage.
 */
export const arenaEvent = onchainTable(
  "arena_event",
  (t) => ({
    id: t.text().primaryKey(),
    kind: t.text().notNull(),
    source: t.text().notNull(),
    round: t.integer(),
    tokenId: t.bigint(),
    // The wallet in the event: depositor, payee, sponsor, skin buyer.
    account: t.hex(),
    // Pixels moved; fees (round-started); paid (round-ended, round-cancelled); the frozen balance (cleared).
    amount: t.bigint(),
    // Kind-specific number: target round (sponsorship-moved), agent id (agent-linked), purchase id (skin), count
    // (purchases-imported), players (round-started) or rolled pixels (round-ended, round-cancelled).
    ref: t.bigint(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
    logIndex: t.integer().notNull(),
  }),
  (table) => ({
    tokenIdx: index().on(table.tokenId, table.blockNumber),
    roundIdx: index().on(table.round),
    kindIdx: index().on(table.kind),
    accountIdx: index().on(table.account),
    blockIdx: index().on(table.blockNumber),
  }),
);

export const arenaStats = onchainTable("arena_stats", (t) => ({
  id: t.text().primaryKey(),
  currentRound: t.integer().notNull().default(0),
  currentFree: t.boolean().notNull().default(false),
  // C: the sum of every started round's price.
  cumulative: t.bigint().notNull().default(0n),
  // Normies by state. Registered = active + short.
  activeCount: t.integer().notNull().default(0),
  shortCount: t.integer().notNull().default(0),
  clearedCount: t.integer().notNull().default(0),
  // Sum of Normie balances and of unpaid pools (the storage's totalAllocated and totalPooled).
  totalAllocated: t.bigint().notNull().default(0n),
  totalPooled: t.bigint().notNull().default(0n),
  roundsStarted: t.integer().notNull().default(0),
  roundsEnded: t.integer().notNull().default(0),
  roundsCancelled: t.integer().notNull().default(0),
  // Sum of every started round's players.
  playerEntries: t.integer().notNull().default(0),
  pixelsCharged: t.bigint().notNull().default(0n),
  prizes: t.bigint().notNull().default(0n),
  refunds: t.bigint().notNull().default(0n),
  // Sponsorship from wallets on v3 (pools moved from v2 are in poolsMigrated).
  pixelsSponsored: t.bigint().notNull().default(0n),
  pixelsDeposited: t.bigint().notNull().default(0n),
  pixelsWithdrawn: t.bigint().notNull().default(0n),
  pixelsRescued: t.bigint().notNull().default(0n),
  // Balances and pools moved from v2 at the cutover.
  balancesMigrated: t.bigint().notNull().default(0n),
  poolsMigrated: t.bigint().notNull().default(0n),
  // The storage's purchaseCount: counts imported from v2 plus v3 purchases.
  skinPurchases: t.integer().notNull().default(0),
  // Pixels of every indexed purchase row, v2 history included.
  skinPixels: t.bigint().notNull().default(0n),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
}));

// ──────────────────────────────────────────────
//  On-chain personas (NormiesPersona)
// ──────────────────────────────────────────────

// The override each token has now (one row per token that ever had one; cleared rows keep cleared = true).
export const personaOverride = onchainTable("persona_override", (t) => ({
  tokenId: t.bigint().primaryKey(),
  pointer: t.hex(), // SSTORE2 pointer holding the abi-encoded PersonaOverride; null once cleared
  fieldMask: t.integer().notNull(),
  cleared: t.boolean().notNull(),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
  txHash: t.hex().notNull(),
}));

// Every set and clear, oldest first. Old pointers stay readable on chain, so each row is a full past version.
export const personaOverrideEvent = onchainTable(
  "persona_override_event",
  (t) => ({
    id: t.text().primaryKey(), // `${block}-${logIndex}`
    tokenId: t.bigint().notNull(),
    kind: t.text().notNull(), // "set" | "clear"
    pointer: t.hex(),
    fieldMask: t.integer().notNull(),
    blockNumber: t.bigint().notNull(),
    timestamp: t.bigint().notNull(),
    txHash: t.hex().notNull(),
  }),
  (table) => ({
    tokenBlockIdx: index().on(table.tokenId, table.blockNumber),
  }),
);

// Generator versions NormiesPersona has pointed at, oldest first.
export const personaGenerator = onchainTable("persona_generator", (t) => ({
  id: t.text().primaryKey(), // `${block}-${logIndex}`
  previousGenerator: t.hex().notNull(),
  generator: t.hex().notNull(),
  blockNumber: t.bigint().notNull(),
  timestamp: t.bigint().notNull(),
  txHash: t.hex().notNull(),
}));
