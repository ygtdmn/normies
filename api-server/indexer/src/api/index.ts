import { db } from "ponder:api";
import schema from "ponder:schema";
import { Hono } from "hono";
import { queryInt } from "./query.js";
import { hexToBytes } from "viem";
import { isCustomizedArt } from "../lib/customized.js";
import { eq, desc, count, asc, and, gt, lt, lte, inArray, sql } from "ponder";
import pg from "pg";
import pixelMarketApi from "./pixel-market.js";
import revshareApi from "./revshare.js";
import arenaApi from "./arena.js";
import { batchLimit, mayWrite } from "./guards.js";

const app = new Hono();
app.use(batchLimit);
// Pixel Market routes (/pixels/*, /market/*, /canvas/sinks, /burns/pending/legacy)
app.route("/", pixelMarketApi);
// Revenue share routes (/revshare/*)
app.route("/", revshareApi);
// Normies Arena routes (/arena/*)
app.route("/", arenaApi);
// Burn commitment ids restart at 0 on the V2 canvas; `?version=` picks the
// generation and defaults to the newest one configured.
const DEFAULT_BURN_VERSION = process.env.PONDER_CANVAS_V2_ADDRESS ? 2 : 1;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const RARITY_LEGENDARY_CONFIG_ID = "default";

// The legendary list's curation (its display order and the upcoming entries; which
// tokens are legendary comes from the chain) must be writable at serve time and
// survive reindexes. Ponder's `db` (ponder:api) is read-only while serving,
// and onchain tables get rebuilt on every reindex — both make it the wrong home
// for this. Instead we keep a plain table in the `public` schema (which Ponder
// never touches) and read/write it through our own pool.
// Small pool — this only serves rare admin-config reads/writes. Ponder makes its
// own API connection read-only while serving; this separate pool talks to the
// same writable primary the indexer writes to, so writes succeed here.
const adminPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 3,
  idleTimeoutMillis: 30_000,
});
// An unhandled 'error' on an idle client would crash the process — log instead.
adminPool.on("error", (err) => console.error("adminPool idle client error:", err));
const ADMIN_CONFIG_TABLE = "public.rarity_legendary_config_admin";
let adminTableReady: Promise<void> | null = null;

function ensureAdminConfigTable(): Promise<void> {
  if (!adminTableReady) {
    adminTableReady = adminPool
      .query(
        `CREATE TABLE IF NOT EXISTS ${ADMIN_CONFIG_TABLE} (
          id text PRIMARY KEY,
          current_json text NOT NULL,
          upcoming_json text NOT NULL,
          updated_at bigint NOT NULL,
          updated_by text
        )`,
      )
      .then(() => undefined)
      .catch((err) => {
        adminTableReady = null; // let the next caller retry
        throw err;
      });
  }
  return adminTableReady;
}

// Nothing curated yet (a new database): the chain's legendaries, newest first, and nothing upcoming.
const RARITY_LEGENDARY_DEFAULT = { current: [] as unknown[], upcoming: [] as unknown[] };

// ──────────────────────────────────────────────
//  Helpers
// ──────────────────────────────────────────────

function parsePagination(c: { req: { query: (key: string) => string | undefined } }) {
  const limit = queryInt(c.req.query("limit"), 50, 1, 100);
  const offset = queryInt(c.req.query("offset"), 0, 0);
  return { limit, offset };
}

function parseBulkPagination(c: { req: { query: (key: string) => string | undefined } }) {
  const limit = queryInt(c.req.query("limit"), 10_000, 1, 10_000);
  const offset = queryInt(c.req.query("offset"), 0, 0);
  return { limit, offset };
}

function serializeBigints<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[key] = typeof value === "bigint" ? value.toString() : value;
  }
  return result;
}

function parseTokenIds(raw: unknown): bigint[] {
  if (!Array.isArray(raw)) return [];
  const ids = new Set<bigint>();
  for (const value of raw) {
    try {
      ids.add(BigInt(String(value)));
    } catch {
      // skip malformed token ids
    }
  }
  return Array.from(ids);
}

function emptyZombieState(tokenId: bigint): Record<string, unknown> {
  return {
    tokenId: tokenId.toString(),
    isZombie: false,
    poolIndex: null,
    bitmap: null,
    attributesJson: null,
    qualifyingWallet: null,
    commitId: null,
    blockNumber: null,
    timestamp: null,
    txHash: null,
  };
}

function defaultZombieStatus(): Record<string, unknown> {
  return {
    paused: true,
    merkleRoot: null,
    seedBlock: null,
    seed: null,
    seedLocked: false,
    poolSize: 0,
    poolSealed: false,
    blockNumber: null,
    timestamp: null,
    txHash: null,
  };
}

function emptyLegendaryCanvasState(tokenId: bigint): Record<string, unknown> {
  return {
    tokenId: tokenId.toString(),
    isLegendary: false,
    artistName: null,
    operator: null,
    blockNumber: null,
    timestamp: null,
    txHash: null,
  };
}

/** Wallet burns name no receiver (receiverTokenId is 0), so they count for no Normie. */
function burnsIntoNormies<T extends { toWallet: boolean }>(commitments: T[]): T[] {
  return commitments.filter((commitment) => !commitment.toWallet);
}

function buildBurnSummaries(
  commitments: Array<{
    id: string;
    receiverTokenId: bigint;
    tokenCount: number;
  }>,
  burnedTokens: Array<{
    tokenId: bigint;
    commitmentId: string | null;
  }>,
) {
  const burnedByCommitment = new Map<string, bigint[]>();
  for (const row of burnedTokens) {
    if (row.commitmentId === null) continue;
    const rows = burnedByCommitment.get(row.commitmentId) ?? [];
    rows.push(row.tokenId);
    burnedByCommitment.set(row.commitmentId, rows);
  }

  const receiverBurnedTokens = new Map<bigint, bigint[]>();
  const directCounts = new Map<bigint, number>();
  for (const commitment of commitments) {
    const receiverId = commitment.receiverTokenId;
    directCounts.set(receiverId, (directCounts.get(receiverId) ?? 0) + commitment.tokenCount);

    const tokenIds = burnedByCommitment.get(commitment.id) ?? [];
    if (tokenIds.length > 0) {
      const rows = receiverBurnedTokens.get(receiverId) ?? [];
      rows.push(...tokenIds);
      receiverBurnedTokens.set(receiverId, rows);
    }
  }

  function resolveDeep(tokenId: bigint, visited: Set<bigint>): number {
    if (visited.has(tokenId)) return 0;
    visited.add(tokenId);

    const tokenIds = receiverBurnedTokens.get(tokenId) ?? [];
    let total = 0;
    for (const burnedTokenId of tokenIds) {
      total += 1;
      if (receiverBurnedTokens.has(burnedTokenId)) {
        total += resolveDeep(burnedTokenId, visited);
      }
    }
    return total;
  }

  const recursiveCounts = new Map<bigint, number>();
  for (const receiverId of receiverBurnedTokens.keys()) {
    recursiveCounts.set(receiverId, resolveDeep(receiverId, new Set()));
  }

  return { directCounts, recursiveCounts };
}

function numberMapToRecord(map: Map<bigint, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [tokenId, count] of map) out[tokenId.toString()] = count;
  return out;
}

function parseBlockNumberParam(raw: string | undefined): bigint | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const blockNumber = BigInt(raw);
  return blockNumber >= 0n ? blockNumber : null;
}

function logIndexFromId(id: string): number {
  const raw = id.split("-").pop();
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareBlockLog(
  a: { id?: string; blockNumber: bigint; logIndex?: number },
  b: { id?: string; blockNumber: bigint; logIndex?: number },
): number {
  if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
  const aLog = a.logIndex ?? (a.id ? logIndexFromId(a.id) : 0);
  const bLog = b.logIndex ?? (b.id ? logIndexFromId(b.id) : 0);
  return aLog - bLog;
}

function latestByToken<T extends { tokenId: bigint; blockNumber: bigint; id?: string; logIndex?: number }>(
  rows: T[],
): Map<bigint, T> {
  const latest = new Map<bigint, T>();
  for (const row of [...rows].sort(compareBlockLog)) {
    latest.set(row.tokenId, row);
  }
  return latest;
}

function buildHistoricalOwners(
  transfers: Array<{
    tokenId: bigint;
    from: `0x${string}`;
    to: `0x${string}`;
    blockNumber: bigint;
    logIndex: number;
  }>,
): Map<bigint, `0x${string}`> {
  const owners = new Map<bigint, `0x${string}`>();
  for (const row of [...transfers].sort(compareBlockLog)) {
    if (row.to.toLowerCase() === ZERO_ADDRESS) owners.delete(row.tokenId);
    else owners.set(row.tokenId, row.to);
  }
  return owners;
}

/**
 * Grid size and blank-canvas flag per token at a block, from the canvas service events. A burn resets both on-chain
 * (storage resetTokenState), so services from before a token's latest burn are dropped.
 */
function buildHistoricalCanvasServices(
  sinks: Array<{ tokenId: bigint; kind: string; toSize: number | null; blockNumber: bigint }>,
  transfers: Array<{ tokenId: bigint; to: string; blockNumber: bigint }>,
): Map<bigint, { gridSize: number; baseCleared: boolean }> {
  const lastBurn = new Map<bigint, bigint>();
  for (const row of transfers) {
    if (row.to.toLowerCase() !== ZERO_ADDRESS) continue;
    const prev = lastBurn.get(row.tokenId);
    if (prev === undefined || row.blockNumber > prev) lastBurn.set(row.tokenId, row.blockNumber);
  }
  const out = new Map<bigint, { gridSize: number; baseCleared: boolean }>();
  for (const row of [...sinks].sort((a, b) => (a.blockNumber < b.blockNumber ? -1 : a.blockNumber > b.blockNumber ? 1 : 0))) {
    const burn = lastBurn.get(row.tokenId);
    if (burn !== undefined && row.blockNumber <= burn) continue;
    const entry = out.get(row.tokenId) ?? { gridSize: 40, baseCleared: false };
    if (row.kind === "enlarge" && row.toSize !== null) entry.gridSize = Math.max(entry.gridSize, row.toSize);
    if (row.kind === "clearBase") entry.baseCleared = true;
    out.set(row.tokenId, entry);
  }
  return out;
}

function buildHistoricalCanvasStates(
  blockNumber: bigint,
  tokenRows: Array<{
    tokenId: bigint;
    rawImageData?: `0x${string}`;
    blockNumber: bigint;
    timestamp: bigint;
    txHash: `0x${string}`;
  }>,
  transforms: Array<{
    id: string;
    tokenId: bigint;
    changeCount: number;
    newPixelCount: number;
    transformBitmap: `0x${string}` | null;
    gridSize: number;
    cleared: boolean;
    blockNumber: bigint;
    timestamp: bigint;
    txHash: `0x${string}`;
    logIndex: number;
  }>,
  commitments: Array<{
    receiverTokenId: bigint;
    contractVersion: number;
    revealed: boolean;
    totalActions: bigint | null;
    revealBlockNumber: bigint | null;
    revealTimestamp: bigint | null;
    revealTxHash: `0x${string}` | null;
  }>,
  // Post-cutover the pixel ledger is authoritative: once a token has any
  // AttachedChanged event at or before `blockNumber`, its latest `newAttached`
  // replaces the V1 reveal sum (which cannot see withdrawals, deposits or spends).
  ledgerAttached: Map<bigint, { attached: bigint; blockNumber: bigint; timestamp: bigint; txHash: `0x${string}`; logIndex: number }> = new Map(),
  services: Map<bigint, { gridSize: number; baseCleared: boolean }> = new Map(),
) {
  const actionPoints = new Map<bigint, bigint>();
  const actionMeta = new Map<bigint, { blockNumber: bigint; timestamp: bigint; txHash: `0x${string}`; logIndex?: number }>();
  for (const row of commitments) {
    // V2 rewards reach a Normie through the ledger below, and a wallet burn's never do.
    if (row.contractVersion !== 1) continue;
    if (!row.revealed || row.revealBlockNumber === null || row.totalActions === null) continue;
    if (row.revealBlockNumber > blockNumber) continue;
    const current = actionPoints.get(row.receiverTokenId) ?? 0n;
    actionPoints.set(row.receiverTokenId, current + row.totalActions);
    const nextMeta = {
      blockNumber: row.revealBlockNumber,
      timestamp: row.revealTimestamp ?? 0n,
      txHash: row.revealTxHash ?? ZERO_ADDRESS,
    };
    const currentMeta = actionMeta.get(row.receiverTokenId);
    if (!currentMeta || compareBlockLog(nextMeta, currentMeta) >= 0) {
      actionMeta.set(row.receiverTokenId, nextMeta);
    }
  }
  for (const [tokenId, entry] of ledgerAttached) {
    actionPoints.set(tokenId, entry.attached);
    actionMeta.set(tokenId, entry);
  }

  const latestTransforms = latestByToken(transforms);
  const states = new Map<string, Record<string, unknown>>();
  for (const row of tokenRows) {
    const transform = latestTransforms.get(row.tokenId);
    const live = transform && !transform.cleared ? transform : undefined;
    const apMeta = actionMeta.get(row.tokenId);
    const meta = transform && (!apMeta || compareBlockLog(transform, apMeta) >= 0)
      ? transform
      : apMeta ?? row;

    // Same rule as the live index and NormiesRendererV7: the art differs from the base art.
    const service = services.get(row.tokenId);
    const gridSize = Math.max(transform?.gridSize ?? 40, service?.gridSize ?? 40);
    const baseCleared = service?.baseCleared ?? false;
    const customized = isCustomizedArt(
      gridSize,
      baseCleared,
      live?.transformBitmap ? hexToBytes(live.transformBitmap) : null,
      baseCleared && row.rawImageData ? hexToBytes(row.rawImageData) : null,
    );

    states.set(row.tokenId.toString(), {
      tokenId: row.tokenId.toString(),
      actionPoints: (actionPoints.get(row.tokenId) ?? 0n).toString(),
      customized,
      delegate: ZERO_ADDRESS,
      delegateSetBy: ZERO_ADDRESS,
      latestTransformBitmap: live?.transformBitmap ?? null,
      gridSize: 40,
      baseCleared: false,
      lockedPixels: live?.changeCount ?? 0,
      blockNumber: meta.blockNumber.toString(),
      timestamp: meta.timestamp.toString(),
      txHash: meta.txHash,
    });
  }
  return states;
}

/** Grid size and blank base come from the canvas services a token bought, as they do in the live state. */
function applyCanvasServices(
  states: Map<string, Record<string, unknown>>,
  services: Array<{ tokenId: bigint; kind: string; toSize: number | null }>,
) {
  for (const { tokenId, kind, toSize } of services) {
    const state = states.get(tokenId.toString());
    if (!state) continue;
    // A canvas only ever grows.
    if (kind === "enlarge") state.gridSize = Math.max(Number(state.gridSize), toSize ?? 0);
    if (kind === "clearBase") state.baseCleared = true;
  }
}

function buildHistoricalZombieStates(
  blockNumber: bigint,
  commitments: Array<{
    commitId: bigint;
    qualifyingWallet: `0x${string}`;
    tokenId: bigint;
    revealed: boolean;
    cancelled: boolean;
    poolIndex: bigint | null;
    revealBlockNumber: bigint | null;
    revealTimestamp: bigint | null;
    revealTxHash: `0x${string}` | null;
    cancelBlockNumber: bigint | null;
  }>,
  poolItems: Array<{ poolIndex: bigint; bitmap: `0x${string}`; attributesJson: string }>,
) {
  const poolByIndex = new Map(poolItems.map((item) => [item.poolIndex.toString(), item]));
  const latest = new Map<bigint, typeof commitments[number]>();
  for (const row of commitments) {
    if (!row.revealed || row.revealBlockNumber === null || row.poolIndex === null) continue;
    if (row.revealBlockNumber > blockNumber) continue;
    if (row.cancelled && row.cancelBlockNumber !== null && row.cancelBlockNumber <= blockNumber) continue;
    const existing = latest.get(row.tokenId);
    if (!existing || (existing.revealBlockNumber ?? 0n) < row.revealBlockNumber) latest.set(row.tokenId, row);
  }

  const states = new Map<string, Record<string, unknown>>();
  for (const row of latest.values()) {
    if (row.poolIndex === null || row.revealBlockNumber === null) continue;
    const poolItem = poolByIndex.get(row.poolIndex.toString());
    states.set(row.tokenId.toString(), {
      tokenId: row.tokenId.toString(),
      isZombie: true,
      poolIndex: row.poolIndex.toString(),
      bitmap: poolItem?.bitmap ?? null,
      attributesJson: poolItem?.attributesJson ?? null,
      qualifyingWallet: row.qualifyingWallet,
      commitId: row.commitId.toString(),
      blockNumber: row.revealBlockNumber.toString(),
      timestamp: row.revealTimestamp?.toString() ?? null,
      txHash: row.revealTxHash ?? null,
    });
  }
  return states;
}

function buildHistoricalLegendaryCanvasStates(
  events: Array<{
    id: string;
    tokenId: bigint;
    isLegendary: boolean;
    artistName: string | null;
    operator: `0x${string}` | null;
    blockNumber: bigint;
    timestamp: bigint;
    txHash: `0x${string}`;
  }>,
) {
  const latest = latestByToken(events);
  const states = new Map<string, Record<string, unknown>>();
  for (const row of latest.values()) {
    states.set(row.tokenId.toString(), {
      tokenId: row.tokenId.toString(),
      isLegendary: row.isLegendary,
      artistName: row.artistName,
      operator: row.operator,
      blockNumber: row.blockNumber.toString(),
      timestamp: row.timestamp.toString(),
      txHash: row.txHash,
    });
  }
  return states;
}

function parseJsonArray(raw: string): unknown[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

interface RarityLegendaryConfigRow {
  id: string;
  currentJson: string;
  upcomingJson: string;
  updatedAt: bigint;
  updatedBy: string | null;
}

async function getRarityLegendaryConfigRow(): Promise<RarityLegendaryConfigRow> {
  await ensureAdminConfigTable();
  const { rows } = await adminPool.query<{
    id: string;
    current_json: string;
    upcoming_json: string;
    updated_at: string; // pg returns bigint as string
    updated_by: string | null;
  }>(
    `SELECT id, current_json, upcoming_json, updated_at, updated_by
       FROM ${ADMIN_CONFIG_TABLE} WHERE id = $1 LIMIT 1`,
    [RARITY_LEGENDARY_CONFIG_ID],
  );

  const existing = rows[0];
  if (existing) {
    return {
      id: existing.id,
      currentJson: existing.current_json,
      upcomingJson: existing.upcoming_json,
      updatedAt: BigInt(existing.updated_at),
      updatedBy: existing.updated_by,
    };
  }

  // No row saved yet — serve the in-memory default without writing.
  return {
    id: RARITY_LEGENDARY_CONFIG_ID,
    currentJson: JSON.stringify(RARITY_LEGENDARY_DEFAULT.current),
    upcomingJson: JSON.stringify(RARITY_LEGENDARY_DEFAULT.upcoming),
    updatedAt: BigInt(Math.floor(Date.now() / 1000)),
    updatedBy: "default",
  };
}

async function saveRarityLegendaryConfig(
  current: unknown[],
  upcoming: unknown[],
  updatedBy: string | null,
): Promise<void> {
  await ensureAdminConfigTable();
  const now = Math.floor(Date.now() / 1000);
  await adminPool.query(
    `INSERT INTO ${ADMIN_CONFIG_TABLE} (id, current_json, upcoming_json, updated_at, updated_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET
         current_json = EXCLUDED.current_json,
         upcoming_json = EXCLUDED.upcoming_json,
         updated_at = EXCLUDED.updated_at,
         updated_by = EXCLUDED.updated_by`,
    [RARITY_LEGENDARY_CONFIG_ID, JSON.stringify(current), JSON.stringify(upcoming), now, updatedBy],
  );
}

function itemId(item: unknown): number {
  return Number((item as { id?: unknown } | null)?.id);
}

/**
 * The legendary list. Which tokens are legendary, and their artists, come from the chain
 * (NormiesLegendaryCanvas, set by the Admin Safe); the curated row only orders them (its `current`)
 * and lists the upcoming ones. A token the chain made legendary that the curation doesn't list yet
 * comes first, newest first; a curated one the chain doesn't mark (any more) is left out, and so is an
 * upcoming one that is legendary already.
 */
async function legendaryList(row: RarityLegendaryConfigRow) {
  const onchain = await db
    .select({ tokenId: schema.legendaryCanvasTrait.tokenId, artistName: schema.legendaryCanvasTrait.artistName })
    .from(schema.legendaryCanvasTrait)
    .where(eq(schema.legendaryCanvasTrait.isLegendary, true))
    .orderBy(desc(schema.legendaryCanvasTrait.blockNumber), desc(schema.legendaryCanvasTrait.tokenId));
  const artists = new Map(onchain.map((r) => [Number(r.tokenId), r.artistName ?? ""]));

  const curated = [...new Set(parseJsonArray(row.currentJson).map(itemId))].filter((id) => artists.has(id));
  const order = [...artists.keys()].filter((id) => !curated.includes(id)).concat(curated);
  return {
    current: order.map((id) => ({ id, artist: artists.get(id) })),
    upcoming: parseJsonArray(row.upcomingJson).filter((item) => !artists.has(itemId(item))),
    updatedAt: row.updatedAt.toString(),
    updatedBy: row.updatedBy,
  };
}

// ──────────────────────────────────────────────
//  Existing: Ownership & Delegation
// ──────────────────────────────────────────────

app.get("/owner/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select({ owner: schema.normieOwner.owner })
    .from(schema.normieOwner)
    .where(eq(schema.normieOwner.tokenId, tokenId))
    .limit(1);

  if (!row) return c.json({ error: "Token not found" }, 404);

  return c.json({ tokenId: tokenId.toString(), owner: row.owner });
});

app.get("/tokens/:address", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;

  const rows = await db
    .select({ tokenId: schema.normieOwner.tokenId })
    .from(schema.normieOwner)
    .where(eq(schema.normieOwner.owner, address));

  return c.json(rows.map((r) => r.tokenId.toString()));
});

app.get("/delegations/:address", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;

  const rows = await db
    .select({ tokenId: schema.delegation.tokenId })
    .from(schema.delegation)
    .where(eq(schema.delegation.delegate, address));

  return c.json(rows.map((r) => r.tokenId.toString()));
});

// Same lookup, but filtered down to the delegations NormiesCanvas would still
// honour. A delegation goes stale silently when the token is transferred:
// `_isAuthorizedTransformer` requires `delegates[id] == you` AND
// `delegateSetBy[id] == ownerOf(id)`, so a delegation set by a previous owner
// survives in the `delegation` table while `setTransformBitmap` reverts with
// NotTokenOwnerOrDelegate. Doing the check here saves every client an
// ownerOf/delegates/delegateSetBy multicall over the whole candidate list.
app.get("/delegations/:address/active", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;

  const rows = await db
    .select({ tokenId: schema.delegation.tokenId })
    .from(schema.delegation)
    .where(eq(schema.delegation.delegate, address));

  const tokenIds = rows.map((r) => r.tokenId);
  if (tokenIds.length === 0) return c.json([]);

  const [states, owners] = await Promise.all([
    db
      .select({
        tokenId: schema.canvasTokenState.tokenId,
        delegate: schema.canvasTokenState.delegate,
        delegateSetBy: schema.canvasTokenState.delegateSetBy,
      })
      .from(schema.canvasTokenState)
      .where(inArray(schema.canvasTokenState.tokenId, tokenIds)),
    db
      .select({ tokenId: schema.normieOwner.tokenId, owner: schema.normieOwner.owner })
      .from(schema.normieOwner)
      .where(inArray(schema.normieOwner.tokenId, tokenIds)),
  ]);

  const stateById = new Map(states.map((s) => [s.tokenId, s]));
  const ownerById = new Map(owners.map((o) => [o.tokenId, o.owner]));

  const active = tokenIds
    .filter((tokenId) => {
      const state = stateById.get(tokenId);
      const owner = ownerById.get(tokenId);
      if (!state || !owner) return false;
      return (
        state.delegate.toLowerCase() === address &&
        state.delegateSetBy.toLowerCase() === owner.toLowerCase()
      );
    })
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return c.json(
    active.map((tokenId) => ({ tokenId: tokenId.toString(), owner: ownerById.get(tokenId) })),
  );
});

// ──────────────────────────────────────────────
//  Token data & Canvas state
// ──────────────────────────────────────────────

app.get("/token-data/count", async (c) => {
  const [row] = await db.select({ total: count() }).from(schema.tokenData);
  return c.json({ count: row?.total ?? 0 });
});

app.get("/token-data/all", async (c) => {
  const { limit, offset } = parseBulkPagination(c);

  const rows = await db
    .select()
    .from(schema.tokenData)
    .orderBy(asc(schema.tokenData.tokenId))
    .limit(limit + 1)
    .offset(offset);

  const page = rows.slice(0, limit);
  return c.json({
    tokens: page.map(serializeBigints),
    hasMore: rows.length > limit,
  });
});

app.get("/token-data/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.tokenData)
    .where(eq(schema.tokenData.tokenId, tokenId))
    .limit(1);

  if (!row) return c.json({ error: "Token data not found" }, 404);
  return c.json(serializeBigints(row));
});

app.post("/token-data/batch", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { tokenIds?: unknown };
  const ids = parseTokenIds(body.tokenIds);
  if (ids.length === 0) return c.json({ tokens: {} });

  const rows = await db
    .select()
    .from(schema.tokenData)
    .where(inArray(schema.tokenData.tokenId, ids));

  const tokens: Record<string, unknown> = {};
  for (const row of rows) tokens[row.tokenId.toString()] = serializeBigints(row);
  return c.json({ tokens });
});

app.get("/canvas-state/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.canvasTokenState)
    .where(eq(schema.canvasTokenState.tokenId, tokenId))
    .limit(1);

  if (!row) return c.json({ error: "Canvas state not found" }, 404);
  return c.json(serializeBigints(row));
});

app.post("/canvas-state/batch", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { tokenIds?: unknown };
  const ids = parseTokenIds(body.tokenIds);
  if (ids.length === 0) return c.json({ states: {} });

  const rows = await db
    .select()
    .from(schema.canvasTokenState)
    .where(inArray(schema.canvasTokenState.tokenId, ids));

  const states: Record<string, unknown> = {};
  for (const row of rows) states[row.tokenId.toString()] = serializeBigints(row);
  return c.json({ states });
});

// ──────────────────────────────────────────────
//  Zombie state
// ──────────────────────────────────────────────

app.get("/zombie-state/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.zombieTokenState)
    .where(eq(schema.zombieTokenState.tokenId, tokenId))
    .limit(1);

  return c.json(row ? serializeBigints(row) : emptyZombieState(tokenId));
});

app.post("/zombie-state/batch", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { tokenIds?: unknown };
  const ids = parseTokenIds(body.tokenIds);
  if (ids.length === 0) return c.json({ states: {} });

  const rows = await db
    .select()
    .from(schema.zombieTokenState)
    .where(inArray(schema.zombieTokenState.tokenId, ids));

  const states: Record<string, unknown> = {};
  for (const tokenId of ids) states[tokenId.toString()] = emptyZombieState(tokenId);
  for (const row of rows) states[row.tokenId.toString()] = serializeBigints(row);
  return c.json({ states });
});

app.get("/zombies/status", async (c) => {
  const [row] = await db
    .select()
    .from(schema.zombieConfig)
    .where(eq(schema.zombieConfig.id, "global"))
    .limit(1);

  return c.json(row ? serializeBigints(row) : defaultZombieStatus());
});

app.get("/zombies/conversions", async (c) => {
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.zombieCommitment)
    .orderBy(desc(schema.zombieCommitment.blockNumber), desc(schema.zombieCommitment.commitId))
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

app.get("/zombies/wallet/:address", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.zombieCommitment)
    .where(eq(schema.zombieCommitment.qualifyingWallet, address))
    .orderBy(desc(schema.zombieCommitment.blockNumber), desc(schema.zombieCommitment.commitId))
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

app.get("/zombies/token/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const rows = await db
    .select()
    .from(schema.zombieCommitment)
    .where(eq(schema.zombieCommitment.tokenId, tokenId))
    .orderBy(desc(schema.zombieCommitment.blockNumber));

  return c.json(rows.map(serializeBigints));
});

// ──────────────────────────────────────────────
//  Legendary Canvas
// ──────────────────────────────────────────────

app.get("/legendary-canvas/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.legendaryCanvasTrait)
    .where(eq(schema.legendaryCanvasTrait.tokenId, tokenId))
    .limit(1);

  return c.json(row ? serializeBigints(row) : emptyLegendaryCanvasState(tokenId));
});

app.post("/legendary-canvas/batch", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { tokenIds?: unknown };
  const ids = parseTokenIds(body.tokenIds);
  if (ids.length === 0) return c.json({ states: {} });

  const rows = await db
    .select()
    .from(schema.legendaryCanvasTrait)
    .where(inArray(schema.legendaryCanvasTrait.tokenId, ids));

  const states: Record<string, unknown> = {};
  for (const tokenId of ids) states[tokenId.toString()] = emptyLegendaryCanvasState(tokenId);
  for (const row of rows) states[row.tokenId.toString()] = serializeBigints(row);
  return c.json({ states });
});

app.get("/legendary-canvas", async (c) => {
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.legendaryCanvasTrait)
    .where(eq(schema.legendaryCanvasTrait.isLegendary, true))
    .orderBy(desc(schema.legendaryCanvasTrait.blockNumber), desc(schema.legendaryCanvasTrait.tokenId))
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

app.get("/rarity/legendary-config", async (c) => {
  return c.json(await legendaryList(await getRarityLegendaryConfigRow()));
});

// Saves the curation: `current` is the display order (only tokens legendary on chain are shown) and
// `upcoming` the announced ones. Adding or removing a legendary is an Admin Safe transaction.
app.put("/rarity/legendary-config", async (c) => {
  if (!mayWrite(c)) return c.json({ error: "Unauthorized" }, 401);
  const body = (await c.req.json().catch(() => null)) as {
    current?: unknown;
    upcoming?: unknown;
    updatedBy?: unknown;
  } | null;
  if (!body || !Array.isArray(body.current) || !Array.isArray(body.upcoming)) {
    return c.json({ error: "Body must include current[] and upcoming[] arrays" }, 400);
  }

  const updatedBy = typeof body.updatedBy === "string" ? body.updatedBy.slice(0, 120) : null;
  await saveRarityLegendaryConfig(body.current, body.upcoming, updatedBy);

  return c.json(await legendaryList(await getRarityLegendaryConfigRow()));
});

// ──────────────────────────────────────────────
//  Burns: Commitments
// ──────────────────────────────────────────────

// Lists that page by offset end their sort on a unique key: rows of one block have no order of their own, and
// without it a row can show up on two pages or on none.
const NEWEST_BURNS = [
  desc(schema.burnCommitment.blockNumber),
  desc(schema.burnCommitment.contractVersion),
  desc(schema.burnCommitment.commitId),
];

app.get("/burns", async (c) => {
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.burnCommitment)
    .orderBy(...NEWEST_BURNS)
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

app.get("/burns/:commitId", async (c) => {
  const commitId = BigInt(c.req.param("commitId"));
  const versionRaw = c.req.query("version");
  const version = versionRaw === undefined ? DEFAULT_BURN_VERSION : Number(versionRaw);
  if (version !== 1 && version !== 2) return c.json({ error: "version must be 1 or 2" }, 400);

  const [commitment] = await db
    .select()
    .from(schema.burnCommitment)
    .where(eq(schema.burnCommitment.id, `${version}-${commitId}`))
    .limit(1);

  if (!commitment) return c.json({ error: "Commitment not found" }, 404);

  const tokens = await db
    .select()
    .from(schema.burnedToken)
    .where(eq(schema.burnedToken.commitmentId, commitment.id))
    .orderBy(asc(schema.burnedToken.tokenId));

  const serialized = serializeBigints(commitment);
  // Parse pixelCounts JSON back to array if present
  if (typeof serialized.pixelCounts === "string") {
    try {
      serialized.pixelCounts = JSON.parse(serialized.pixelCounts as string);
    } catch { /* leave as string */ }
  }

  return c.json({
    ...serialized,
    burnedTokens: tokens.map(serializeBigints),
  });
});

app.get("/burns/address/:address", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.burnCommitment)
    .where(eq(schema.burnCommitment.owner, address))
    .orderBy(...NEWEST_BURNS)
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

app.get("/burns/receiver/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.burnCommitment)
    // Wallet burns store receiverTokenId 0, so they must not show up under token #0.
    .where(and(eq(schema.burnCommitment.receiverTokenId, tokenId), eq(schema.burnCommitment.toWallet, false)))
    .orderBy(...NEWEST_BURNS)
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

// ──────────────────────────────────────────────
//  Burns: Individual Burned Tokens
// ──────────────────────────────────────────────

app.get("/burned-tokens", async (c) => {
  const { limit, offset } = parsePagination(c);

  const rows = await db
    .select()
    .from(schema.burnedToken)
    .orderBy(desc(schema.burnedToken.blockNumber), desc(schema.burnedToken.tokenId))
    .limit(limit)
    .offset(offset);

  return c.json(rows.map(serializeBigints));
});

// Every burned token id in one compact response, ascending. The site's collection wall dims burned
// tiles from this; paging /burned-tokens 100 at a time took thirty-odd requests. Registered before
// /burned-tokens/:tokenId so "ids" is not read as a token id.
app.get("/burned-tokens/ids", async (c) => {
  const rows = await db
    .select({ tokenId: schema.burnedToken.tokenId })
    .from(schema.burnedToken)
    .orderBy(asc(schema.burnedToken.tokenId));

  const ids = rows.map((r) => Number(r.tokenId));
  return c.json({ count: ids.length, ids });
});

app.get("/burned-tokens/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.burnedToken)
    .where(eq(schema.burnedToken.tokenId, tokenId))
    .limit(1);

  if (!row) return c.json({ error: "Token not found in burn records" }, 404);

  const [commitment] = row.commitmentId === null ? [] : await db
    .select()
    .from(schema.burnCommitment)
    .where(eq(schema.burnCommitment.id, row.commitmentId))
    .limit(1);

  return c.json({
    ...serializeBigints(row),
    commitment: commitment ? serializeBigints(commitment) : null,
  });
});

// ──────────────────────────────────────────────
//  Transforms
// ──────────────────────────────────────────────

const TRANSFORM_ORDER = [
  schema.pixelTransform.timestamp,
  schema.pixelTransform.blockNumber,
  schema.pixelTransform.logIndex,
];
const OLDEST_TRANSFORMS = TRANSFORM_ORDER.map((column) => asc(column));
const NEWEST_TRANSFORMS = TRANSFORM_ORDER.map((column) => desc(column));

app.get("/transforms", async (c) => {
  const { limit, offset } = parsePagination(c);
  const afterTimestampRaw = c.req.query("after_timestamp") ?? c.req.query("since_timestamp");
  const sortRaw = c.req.query("sort");
  const sort = sortRaw === "asc" || sortRaw === "desc"
    ? sortRaw
    : afterTimestampRaw
      ? "asc"
      : "desc";

  let afterTimestamp: bigint | undefined;
  if (afterTimestampRaw !== undefined) {
    try {
      afterTimestamp = BigInt(afterTimestampRaw);
      if (afterTimestamp < 0n) throw new Error("negative timestamp");
    } catch {
      return c.json({ error: "`after_timestamp` must be a non-negative unix timestamp string" }, 400);
    }
  }

  const rows = afterTimestamp !== undefined
    ? sort === "asc"
      ? await db
          .select()
          .from(schema.pixelTransform)
          .where(gt(schema.pixelTransform.timestamp, afterTimestamp))
          .orderBy(...OLDEST_TRANSFORMS)
          .limit(limit + 1)
          .offset(offset)
      : await db
          .select()
          .from(schema.pixelTransform)
          .where(gt(schema.pixelTransform.timestamp, afterTimestamp))
          .orderBy(...NEWEST_TRANSFORMS)
          .limit(limit + 1)
          .offset(offset)
    : sort === "asc"
      ? await db
          .select()
          .from(schema.pixelTransform)
          .orderBy(...OLDEST_TRANSFORMS)
          .limit(limit + 1)
          .offset(offset)
      : await db
          .select()
          .from(schema.pixelTransform)
          .orderBy(...NEWEST_TRANSFORMS)
          .limit(limit + 1)
          .offset(offset);

  const page = rows.slice(0, limit);
  const events = page.map((r) => {
    const serialized = serializeBigints(r);
    delete serialized.transformBitmap;
    return serialized;
  });
  const tokenIds = Array.from(new Set(page.map((r) => r.tokenId.toString())));

  return c.json({
    events,
    tokenIds,
    count: events.length,
    hasMore: rows.length > limit,
    afterTimestamp: afterTimestamp?.toString() ?? null,
  });
});

// Versions are numbered oldest-first so `offset + i` here matches the
// `/transforms/:tokenId/:index` lookup; pass `sort=desc` for newest-first.
app.get("/transforms/:tokenId", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));
  const { limit, offset } = parsePagination(c);
  const includeBitmap = c.req.query("bitmap") === "true";
  const newestFirst = c.req.query("sort") === "desc";

  const rows = await db
    .select()
    .from(schema.pixelTransform)
    .where(eq(schema.pixelTransform.tokenId, tokenId))
    .orderBy(
      newestFirst ? desc(schema.pixelTransform.blockNumber) : asc(schema.pixelTransform.blockNumber),
      newestFirst ? desc(schema.pixelTransform.logIndex) : asc(schema.pixelTransform.logIndex),
    )
    .limit(limit)
    .offset(offset);

  return c.json(
    rows.map((r) => {
      const serialized = serializeBigints(r);
      if (!includeBitmap) delete serialized.transformBitmap;
      return serialized;
    }),
  );
});

app.get("/transforms/:tokenId/latest", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));

  const [row] = await db
    .select()
    .from(schema.pixelTransform)
    .where(eq(schema.pixelTransform.tokenId, tokenId))
    .orderBy(desc(schema.pixelTransform.blockNumber), desc(schema.pixelTransform.logIndex))
    .limit(1);

  if (!row) return c.json({ error: "No transforms found for this token" }, 404);

  return c.json(serializeBigints(row));
});

app.get("/transforms/:tokenId/:index", async (c) => {
  const tokenId = BigInt(c.req.param("tokenId"));
  const version = c.req.param("index");
  if (!/^\d{1,9}$/.test(version)) return c.json({ error: "version must be a whole number" }, 400);
  const index = Number(version);

  const [row] = await db
    .select()
    .from(schema.pixelTransform)
    .where(eq(schema.pixelTransform.tokenId, tokenId))
    .orderBy(asc(schema.pixelTransform.blockNumber), asc(schema.pixelTransform.logIndex))
    .limit(1)
    .offset(index);

  if (!row) return c.json({ error: `Transform version ${index} not found` }, 404);

  return c.json({ ...serializeBigints(row), version: index });
});

// ──────────────────────────────────────────────
//  Activity
// ──────────────────────────────────────────────

app.get("/activity/address/:address", async (c) => {
  const address = c.req.param("address").toLowerCase() as `0x${string}`;
  const { limit, offset } = parsePagination(c);

  const [burns, transforms] = await Promise.all([
    db
      .select()
      .from(schema.burnCommitment)
      .where(eq(schema.burnCommitment.owner, address)),
    db
      .select()
      .from(schema.pixelTransform)
      .where(eq(schema.pixelTransform.transformer, address)),
  ]);

  type ActivityEvent = { type: "burn" | "transform"; blockNumber: string; [key: string]: unknown };
  const events: ActivityEvent[] = [
    ...burns.map((b) => {
      const s = serializeBigints(b);
      return { type: "burn" as const, ...s, blockNumber: String(s.blockNumber) };
    }),
    ...transforms.map((t) => {
      const s = serializeBigints(t);
      delete s.transformBitmap;
      return { type: "transform" as const, ...s, blockNumber: String(s.blockNumber) };
    }),
  ].sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)));

  return c.json(events.slice(offset, offset + limit));
});

// ──────────────────────────────────────────────
//  Stats
// ──────────────────────────────────────────────

app.get("/stats", async (c) => {
  const [burnCommitmentCount] = await db
    .select({ count: count() })
    .from(schema.burnCommitment);

  const [burnedTokenCount] = await db
    .select({ count: count() })
    .from(schema.burnedToken);

  const [transformCount] = await db
    .select({ count: count() })
    .from(schema.pixelTransform);

  const [tokenDataCount] = await db
    .select({ count: count() })
    .from(schema.tokenData);

  const [zombieTokenCount] = await db
    .select({ count: count() })
    .from(schema.zombieTokenState)
    .where(eq(schema.zombieTokenState.isZombie, true));

  const [legendaryCanvasCount] = await db
    .select({ count: count() })
    .from(schema.legendaryCanvasTrait)
    .where(eq(schema.legendaryCanvasTrait.isLegendary, true));

  // Action points only come into existence as burn rewards. The original canvas folded the points
  // carried over from the burned Normies into its BurnRevealed total (V2 moves them at commit and
  // reveals the reward alone), so V1 rows subtract the carry-over; otherwise every move counts twice.
  const revealed = await db
    .select({
      contractVersion: schema.burnCommitment.contractVersion,
      totalActions: schema.burnCommitment.totalActions,
      transferred: schema.burnCommitment.transferredActionPoints,
    })
    .from(schema.burnCommitment)
    .where(eq(schema.burnCommitment.revealed, true));
  let rewarded = 0n;
  let carried = 0n;
  for (const r of revealed) {
    const total = r.totalActions ?? 0n;
    rewarded += r.contractVersion === 1 ? total - r.transferred : total;
    carried += r.transferred;
  }

  const [supply] = await db
    .select()
    .from(schema.pixelSupply)
    .where(eq(schema.pixelSupply.id, "global"))
    .limit(1);
  const [market] = await db
    .select()
    .from(schema.marketStats)
    .where(eq(schema.marketStats.id, "global"))
    .limit(1);
  const [sinkCount] = await db
    .select({ count: count() })
    .from(schema.canvasSinkEvent);

  return c.json({
    totalBurnCommitments: burnCommitmentCount?.count ?? 0,
    totalBurnedTokens: burnedTokenCount?.count ?? 0,
    totalTransforms: transformCount?.count ?? 0,
    totalTokenData: tokenDataCount?.count ?? 0,
    totalZombies: zombieTokenCount?.count ?? 0,
    totalLegendaryCanvases: legendaryCanvasCount?.count ?? 0,
    // Every action point ever created by a burn reward: the supply, since nothing else creates or
    // destroys them (a burned Normie's points move to the receiver).
    totalActionPointsDistributed: rewarded.toString(),
    // Points that moved from burned Normies to receivers over all burns. Not supply.
    totalActionPointsCarried: carried.toString(),
    pixelSupply: {
      totalWallet: (supply?.totalWallet ?? 0n).toString(),
      totalAttached: (supply?.totalAttached ?? 0n).toString(),
      totalMigrated: supply?.totalMigrated ?? 0,
    },
    market: {
      volumeWei: (market?.volumeWei ?? 0n).toString(),
      feesWei: (market?.feesWei ?? 0n).toString(),
      pixelsTraded: (market?.pixelsTraded ?? 0n).toString(),
      fills: market?.fills ?? 0,
      listings: market?.listings ?? 0,
      paused: market?.paused ?? true,
    },
    totalCanvasSinks: sinkCount?.count ?? 0,
  });
});

// ──────────────────────────────────────────────
//  Rarity Snapshot
// ──────────────────────────────────────────────

/** "On" pixels of a 40x40 bitmap, counted in the database. */
const pixelsOf = (bitmap: typeof schema.tokenData.rawImageData | typeof schema.zombieTokenState.bitmap) =>
  sql<number | null>`bit_count(decode(substr(${bitmap}, 3), 'hex'))::int`;

/**
 * The columns of `?slim=1`: what the API server scores and shows a Normie by, with a count in the place of each
 * bitmap. It reads the snapshot every minute, and the full rows are five times the size.
 */
const SLIM = {
  token: {
    tokenId: schema.tokenData.tokenId,
    traitsHex: schema.tokenData.traitsHex,
    displayPixelCount: pixelsOf(schema.tokenData.rawImageData),
  },
  canvas: {
    tokenId: schema.canvasTokenState.tokenId,
    actionPoints: schema.canvasTokenState.actionPoints,
    customized: schema.canvasTokenState.customized,
    gridSize: schema.canvasTokenState.gridSize,
    baseCleared: schema.canvasTokenState.baseCleared,
  },
  zombie: {
    tokenId: schema.zombieTokenState.tokenId,
    isZombie: schema.zombieTokenState.isZombie,
    attributesJson: schema.zombieTokenState.attributesJson,
    displayPixelCount: pixelsOf(schema.zombieTokenState.bitmap),
  },
  legendaryCanvas: {
    tokenId: schema.legendaryCanvasTrait.tokenId,
    isLegendary: schema.legendaryCanvasTrait.isLegendary,
    artistName: schema.legendaryCanvasTrait.artistName,
  },
  agent: {
    tokenId: schema.agentBinding.tokenId,
    timestamp: schema.agentBinding.timestamp,
  },
};

app.get("/rarity/snapshot", async (c) => {
  const slim = c.req.query("slim") === "1";
  const tokenContractRaw = c.req.query("tokenContract");
  const tokenContract = tokenContractRaw
    ? (tokenContractRaw.toLowerCase() as `0x${string}`)
    : undefined;

  const [
    tokenRows,
    ownerRows,
    canvasRows,
    zombieRows,
    legendaryCanvasRows,
    burnedRows,
    commitmentRows,
  ] = await Promise.all([
    slim
      ? db.select(SLIM.token).from(schema.tokenData).orderBy(asc(schema.tokenData.tokenId))
      : db.select().from(schema.tokenData).orderBy(asc(schema.tokenData.tokenId)),
    db.select().from(schema.normieOwner),
    slim ? db.select(SLIM.canvas).from(schema.canvasTokenState) : db.select().from(schema.canvasTokenState),
    slim ? db.select(SLIM.zombie).from(schema.zombieTokenState) : db.select().from(schema.zombieTokenState),
    slim ? db.select(SLIM.legendaryCanvas).from(schema.legendaryCanvasTrait) : db.select().from(schema.legendaryCanvasTrait),
    db.select().from(schema.burnedToken),
    db.select().from(schema.burnCommitment),
  ]);

  const ofContract = tokenContract ? eq(schema.agentBinding.tokenContract, tokenContract) : undefined;
  const agentRows = slim
    ? await db.select(SLIM.agent).from(schema.agentBinding).where(ofContract)
    : await db.select().from(schema.agentBinding).where(ofContract);

  const owners = new Map<bigint, `0x${string}`>();
  for (const row of ownerRows) owners.set(row.tokenId, row.owner);

  const canvasStates = new Map<string, Record<string, unknown>>();
  for (const row of canvasRows) {
    canvasStates.set(row.tokenId.toString(), serializeBigints(row));
  }

  const zombieStates = new Map<string, Record<string, unknown>>();
  for (const row of zombieRows) {
    zombieStates.set(row.tokenId.toString(), serializeBigints(row));
  }

  const legendaryCanvasStates = new Map<string, Record<string, unknown>>();
  for (const row of legendaryCanvasRows) {
    legendaryCanvasStates.set(row.tokenId.toString(), serializeBigints(row));
  }

  const { directCounts, recursiveCounts } = buildBurnSummaries(burnsIntoNormies(commitmentRows), burnedRows);

  const byWallet = new Map<string, {
    wallet: string;
    customizedTokensHeld: number;
    totalRecursiveBurnCount: number;
    totalDirectBurnCount: number;
    tokenIds: number[];
  }>();

  for (const [tokenId, recursiveBurnCount] of recursiveCounts) {
    if (recursiveBurnCount <= 0) continue;
    const owner = owners.get(tokenId);
    if (!owner) continue;

    const wallet = owner.toLowerCase();
    const existing = byWallet.get(wallet) ?? {
      wallet,
      customizedTokensHeld: 0,
      totalRecursiveBurnCount: 0,
      totalDirectBurnCount: 0,
      tokenIds: [],
    };
    existing.customizedTokensHeld += 1;
    existing.totalRecursiveBurnCount += recursiveBurnCount;
    existing.totalDirectBurnCount += directCounts.get(tokenId) ?? 0;
    existing.tokenIds.push(Number(tokenId));
    byWallet.set(wallet, existing);
  }

  const recursiveBurnHolders = [...byWallet.values()]
    .map((wallet) => ({
      ...wallet,
      tokenIds: wallet.tokenIds.sort((a, b) => a - b),
    }))
    .sort((a, b) =>
      b.totalRecursiveBurnCount - a.totalRecursiveBurnCount ||
      b.customizedTokensHeld - a.customizedTokensHeld,
    );

  const tokens = tokenRows.map((row) => {
    const tokenId = row.tokenId.toString();
    const zombie = zombieStates.get(tokenId) ?? null;
    return {
      ...serializeBigints(row),
      // A Zombie counts the pixels of the Zombie art (only there with `slim`).
      ...(zombie?.isZombie && zombie.displayPixelCount != null ? { displayPixelCount: zombie.displayPixelCount } : {}),
      owner: owners.get(row.tokenId)?.toLowerCase() ?? null,
      canvas: canvasStates.get(tokenId) ?? null,
      zombie,
      legendaryCanvas: legendaryCanvasStates.get(tokenId) ?? null,
    };
  });

  return c.json({
    tokens,
    burnedTokenIds: burnedRows.map((row) => row.tokenId.toString()),
    burnCounts: {
      direct: numberMapToRecord(directCounts),
      recursive: numberMapToRecord(recursiveCounts),
    },
    recursiveBurnHolders: {
      wallets: recursiveBurnHolders,
    },
    agentBindings: agentRows.map(serializeBigints),
    stats: {
      totalTokenData: tokenRows.length,
      totalOwners: ownerRows.length,
      totalBurnedTokens: burnedRows.length,
      totalBurnCommitments: commitmentRows.length,
      totalAgentBindings: agentRows.length,
    },
  });
});

app.get("/rarity/snapshot/block/:blockNumber", async (c) => {
  const blockNumber = parseBlockNumberParam(c.req.param("blockNumber"));
  if (blockNumber === null) return c.json({ error: "Invalid blockNumber" }, 400);

  const tokenContractRaw = c.req.query("tokenContract");
  const tokenContract = tokenContractRaw
    ? (tokenContractRaw.toLowerCase() as `0x${string}`)
    : undefined;

  return c.json(await buildHistoricalRaritySnapshot(blockNumber, tokenContract));
});

async function buildHistoricalRaritySnapshot(
  blockNumber: bigint,
  tokenContract?: `0x${string}`,
) {
  const [
    tokenRows,
    transferRows,
    transformRows,
    burnedRows,
    commitmentRows,
    zombieCommitmentRows,
    zombiePoolRows,
    legendaryCanvasEventRows,
    sinkRows,
  ] = await Promise.all([
    db
      .select()
      .from(schema.tokenData)
      .where(lte(schema.tokenData.blockNumber, blockNumber))
      .orderBy(asc(schema.tokenData.tokenId)),
    db
      .select()
      .from(schema.normieTransfer)
      .where(lte(schema.normieTransfer.blockNumber, blockNumber))
      .orderBy(asc(schema.normieTransfer.blockNumber), asc(schema.normieTransfer.logIndex)),
    db
      .select()
      .from(schema.pixelTransform)
      .where(lte(schema.pixelTransform.blockNumber, blockNumber)),
    db
      .select()
      .from(schema.burnedToken)
      .where(lte(schema.burnedToken.blockNumber, blockNumber)),
    db
      .select()
      .from(schema.burnCommitment)
      .where(lte(schema.burnCommitment.blockNumber, blockNumber)),
    db
      .select()
      .from(schema.zombieCommitment)
      .where(lte(schema.zombieCommitment.blockNumber, blockNumber)),
    db.select().from(schema.zombiePoolItem),
    db
      .select()
      .from(schema.legendaryCanvasTraitEvent)
      .where(lte(schema.legendaryCanvasTraitEvent.blockNumber, blockNumber)),
    db
      .select()
      .from(schema.canvasSinkEvent)
      .where(lte(schema.canvasSinkEvent.blockNumber, blockNumber)),
  ]);

  const ledgerRows = await db
    .select()
    .from(schema.pixelLedgerEvent)
    .where(and(eq(schema.pixelLedgerEvent.kind, "attached"), lte(schema.pixelLedgerEvent.blockNumber, blockNumber)))
    .orderBy(asc(schema.pixelLedgerEvent.blockNumber), asc(schema.pixelLedgerEvent.logIndex));
  const ledgerAttached = new Map<bigint, { attached: bigint; blockNumber: bigint; timestamp: bigint; txHash: `0x${string}`; logIndex: number }>();
  for (const row of ledgerRows) {
    if (row.tokenId === null || row.newAttached === null) continue;
    ledgerAttached.set(row.tokenId, {
      attached: row.newAttached,
      blockNumber: row.blockNumber,
      timestamp: row.timestamp,
      txHash: row.txHash,
      logIndex: row.logIndex,
    });
  }

  const agentRows = tokenContract
    ? await db
        .select()
        .from(schema.agentBinding)
        .where(
          and(
            eq(schema.agentBinding.tokenContract, tokenContract),
            lte(schema.agentBinding.blockNumber, blockNumber),
          ),
        )
    : await db
        .select()
        .from(schema.agentBinding)
        .where(lte(schema.agentBinding.blockNumber, blockNumber));

  const owners = buildHistoricalOwners(transferRows);
  const canvasStates = buildHistoricalCanvasStates(
    blockNumber,
    tokenRows,
    transformRows,
    commitmentRows,
    ledgerAttached,
    buildHistoricalCanvasServices(sinkRows, transferRows),
  );
  const zombieStates = buildHistoricalZombieStates(blockNumber, zombieCommitmentRows, zombiePoolRows);
  const legendaryCanvasStates = buildHistoricalLegendaryCanvasStates(legendaryCanvasEventRows);
  const services = await db
    .select()
    .from(schema.canvasSinkEvent)
    .where(lte(schema.canvasSinkEvent.blockNumber, blockNumber));
  applyCanvasServices(canvasStates, services);
  const { directCounts, recursiveCounts } = buildBurnSummaries(burnsIntoNormies(commitmentRows), burnedRows);

  const burnedIds = new Set<bigint>();
  for (const row of burnedRows) burnedIds.add(row.tokenId);
  for (const row of transferRows) {
    if (row.to.toLowerCase() === ZERO_ADDRESS) burnedIds.add(row.tokenId);
  }

  const byWallet = new Map<string, {
    wallet: string;
    customizedTokensHeld: number;
    totalRecursiveBurnCount: number;
    totalDirectBurnCount: number;
    tokenIds: number[];
  }>();

  for (const [tokenId, recursiveBurnCount] of recursiveCounts) {
    if (recursiveBurnCount <= 0) continue;
    const owner = owners.get(tokenId);
    if (!owner) continue;

    const wallet = owner.toLowerCase();
    const existing = byWallet.get(wallet) ?? {
      wallet,
      customizedTokensHeld: 0,
      totalRecursiveBurnCount: 0,
      totalDirectBurnCount: 0,
      tokenIds: [],
    };
    existing.customizedTokensHeld += 1;
    existing.totalRecursiveBurnCount += recursiveBurnCount;
    existing.totalDirectBurnCount += directCounts.get(tokenId) ?? 0;
    existing.tokenIds.push(Number(tokenId));
    byWallet.set(wallet, existing);
  }

  const recursiveBurnHolders = [...byWallet.values()]
    .map((wallet) => ({
      ...wallet,
      tokenIds: wallet.tokenIds.sort((a, b) => a - b),
    }))
    .sort((a, b) =>
      b.totalRecursiveBurnCount - a.totalRecursiveBurnCount ||
      b.customizedTokensHeld - a.customizedTokensHeld,
    );

  const tokens = tokenRows.map((row) => {
    const tokenId = row.tokenId.toString();
    return {
      ...serializeBigints(row),
      owner: owners.get(row.tokenId)?.toLowerCase() ?? null,
      canvas: canvasStates.get(tokenId) ?? null,
      zombie: zombieStates.get(tokenId) ?? null,
      legendaryCanvas: legendaryCanvasStates.get(tokenId) ?? null,
    };
  });

  return {
    blockNumber: blockNumber.toString(),
    historical: true,
    tokens,
    burnedTokenIds: [...burnedIds].map((id) => id.toString()).sort((a, b) => Number(a) - Number(b)),
    burnCounts: {
      direct: numberMapToRecord(directCounts),
      recursive: numberMapToRecord(recursiveCounts),
    },
    recursiveBurnHolders: {
      wallets: recursiveBurnHolders,
    },
    agentBindings: agentRows.map(serializeBigints),
    stats: {
      totalTokenData: tokenRows.length,
      totalOwners: owners.size,
      totalBurnedTokens: burnedIds.size,
      totalBurnCommitments: commitmentRows.length,
      totalAgentBindings: agentRows.length,
    },
  };
}

// ──────────────────────────────────────────────
//  Adapter8004: Agent Bindings
// ──────────────────────────────────────────────

// Single-token lookup: (tokenContract, tokenId) → binding | null
app.get("/agent-binding/:tokenContract/:tokenId", async (c) => {
  const tokenContract = c.req.param("tokenContract").toLowerCase() as `0x${string}`;
  let tokenId: bigint;
  try {
    tokenId = BigInt(c.req.param("tokenId"));
  } catch {
    return c.json({ error: "Invalid tokenId" }, 400);
  }

  const [row] = await db
    .select()
    .from(schema.agentBinding)
    .where(
      and(
        eq(schema.agentBinding.tokenContract, tokenContract),
        eq(schema.agentBinding.tokenId, tokenId),
      ),
    )
    .limit(1);

  if (!row) return c.json({ binding: null });
  return c.json({ binding: serializeBigints(row) });
});

// Batch lookup: POST { tokenContract, tokenIds[] } → { [tokenId]: binding }
app.post("/agent-binding/batch", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as {
    tokenContract?: string;
    tokenIds?: (string | number)[];
  };
  if (!body.tokenContract || !Array.isArray(body.tokenIds) || body.tokenIds.length === 0) {
    return c.json({ bindings: {} });
  }
  const tokenContract = body.tokenContract.toLowerCase() as `0x${string}`;
  const ids = new Set<bigint>();
  for (const raw of body.tokenIds) {
    try {
      ids.add(BigInt(raw));
    } catch {
      // skip malformed
    }
  }
  if (ids.size === 0) return c.json({ bindings: {} });

  const rows = await db
    .select()
    .from(schema.agentBinding)
    .where(
      and(
        eq(schema.agentBinding.tokenContract, tokenContract),
        inArray(schema.agentBinding.tokenId, Array.from(ids)),
      ),
    );

  const bindings: Record<string, unknown> = {};
  for (const r of rows) {
    bindings[r.tokenId.toString()] = serializeBigints(r);
  }
  return c.json({ bindings });
});

// List bindings.
//
//   GET /agent-bindings?limit=N&sort=desc|asc&tokenContract=0x...
//                     &cursor=<agentId>        (excludes the cursor row)
//                     &offset=N                (used only when cursor absent)
//
// Default sort is `desc` (newest agentId first). When `cursor` is supplied the
// next page returns rows on the far side of the cursor in the sort direction
// — `agentId < cursor` for desc, `agentId > cursor` for asc — which keeps
// pagination correct under concurrent inserts without an N+1 offset scan.
app.get("/agent-bindings", async (c) => {
  const { limit, offset } = parsePagination(c);
  const tokenContractRaw = c.req.query("tokenContract");
  const tokenContract = tokenContractRaw
    ? (tokenContractRaw.toLowerCase() as `0x${string}`)
    : undefined;
  const sort = c.req.query("sort") === "asc" ? "asc" : "desc";
  const cursorRaw = c.req.query("cursor");
  let cursor: bigint | undefined;
  if (cursorRaw) {
    try {
      cursor = BigInt(cursorRaw);
    } catch {
      return c.json({ error: "`cursor` must be an integer string" }, 400);
    }
  }

  const conds = [];
  if (tokenContract) conds.push(eq(schema.agentBinding.tokenContract, tokenContract));
  if (cursor !== undefined) {
    conds.push(
      sort === "asc"
        ? gt(schema.agentBinding.agentId, cursor)
        : lt(schema.agentBinding.agentId, cursor),
    );
  }
  const whereClause = conds.length === 0 ? undefined : conds.length === 1 ? conds[0] : and(...conds);
  const orderBy = sort === "asc"
    ? asc(schema.agentBinding.agentId)
    : desc(schema.agentBinding.agentId);

  // Drizzle's chain narrows the return type with each call, so we build the
  // full query inline rather than mutating `let query` (which fails type
  // narrowing). Cursor pagination skips offset; without a cursor we fall back
  // to offset paging for backwards compatibility with the reconciler sweep.
  const rows = cursor === undefined
    ? whereClause
      ? await db
          .select()
          .from(schema.agentBinding)
          .where(whereClause)
          .orderBy(orderBy)
          .limit(limit)
          .offset(offset)
      : await db
          .select()
          .from(schema.agentBinding)
          .orderBy(orderBy)
          .limit(limit)
          .offset(offset)
    : whereClause
      ? await db
          .select()
          .from(schema.agentBinding)
          .where(whereClause)
          .orderBy(orderBy)
          .limit(limit)
      : await db
          .select()
          .from(schema.agentBinding)
          .orderBy(orderBy)
          .limit(limit);

  return c.json({
    bindings: rows.map(serializeBigints),
    hasMore: rows.length === limit,
  });
});

// Cheap count of bindings, optionally filtered by tokenContract. Used by the
// gallery header. Lives next to the list endpoint so a future enrichment can
// fold it into the list response if we want to save a round trip.
app.get("/agent-bindings/count", async (c) => {
  const tokenContractRaw = c.req.query("tokenContract");
  const tokenContract = tokenContractRaw
    ? (tokenContractRaw.toLowerCase() as `0x${string}`)
    : undefined;

  const [row] = tokenContract
    ? await db
        .select({ total: count() })
        .from(schema.agentBinding)
        .where(eq(schema.agentBinding.tokenContract, tokenContract))
    : await db.select({ total: count() }).from(schema.agentBinding);
  return c.json({ count: row?.total ?? 0 });
});

// Agent lookup: agentId → binding | null
app.get("/agent/:agentId", async (c) => {
  let agentId: bigint;
  try {
    agentId = BigInt(c.req.param("agentId"));
  } catch {
    return c.json({ error: "Invalid agentId" }, 400);
  }

  const [row] = await db
    .select()
    .from(schema.agentBinding)
    .where(eq(schema.agentBinding.agentId, agentId))
    .limit(1);

  if (!row) return c.json({ binding: null });
  return c.json({ binding: serializeBigints(row) });
});

export default app;
