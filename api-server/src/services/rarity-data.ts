import { LRUCache } from "lru-cache";
import { hexToBytes } from "viem";
import { publicClient } from "./chain.js";
import { countPixels, decodeTraits } from "../lib/traits.js";
import { generatePersona } from "../lib/persona.js";
import { parseZombieAttributes } from "./zombie-data.js";
import { buildLivePersona } from "./persona-live.js";
import {
    getRaritySnapshot,
    type AgentBindingData,
    type RaritySnapshotData,
    type RaritySnapshotToken,
} from "./ponder-data.js";
import { getListingSnapshot, getListingsStatus, type RarityListing } from "./rarity-listings.js";
import { NORMIES_ADDRESS, RARITY_CACHE_TTL_MS } from "../config.js";

const TOTAL_SUPPLY = 10_000;
/** Each one is a whole collection in memory. */
const HISTORICAL_RARITY_CACHE_MAX = 8;
/** Below the chain's head by this many blocks (about a day), a collection does not change any more. */
const SETTLED_BLOCKS = 7_200n;
const SETTLED_CACHE_TTL_MS = 60 * 60_000;
/** A caller's node may be a little ahead of ours. */
const HEAD_MARGIN_BLOCKS = 25n;
/** Past collections that may wait to be built; one is built at a time. */
const HISTORICAL_QUEUE_MAX = 10;
/** An expired collection is still served while the next one builds, up to this age. Kept short: Vercel may pause that
 *  build once the request that started it is answered. */
const COLLECTION_MAX_STALE_MS = 2 * 60_000;
/** A requested refresh rebuilds a collection at least this old; a younger one is the answer. */
const REFRESH_MIN_AGE_MS = 10_000;
const OPENSEA_ITEM_URL = `https://opensea.io/item/ethereum/${NORMIES_ADDRESS.toLowerCase()}`;

const THE100 = new Set([
    464, 9846, 9197, 8183, 5052, 6227, 7491, 6497, 2623, 9548, 7490, 2449, 6303, 2532, 513, 1384, 9852, 9879, 6143, 820,
    9155, 2286, 7413, 1879, 108, 455, 9999, 1932, 7627, 1188, 9239, 235, 3846, 6765, 9076, 3732, 1476, 7908, 7479, 8576,
    115, 5707, 5816, 9735, 9982, 2908, 9644, 7011, 5679, 7384, 1617, 8990, 4868, 117, 4358, 6241, 5665, 2006, 7976,
    8115, 8759, 7887, 133, 27, 6016, 9980, 7652, 2565, 6884, 1603, 1204, 4057, 9612, 7028, 1898, 4829, 1208, 6793,
    1370, 4354, 9445, 3123, 6309, 615, 7961, 8612, 6155, 3408, 8510, 3837, 999, 8362, 376, 4681, 3465, 9561, 8831,
    5010, 2060, 7374,
]);

export const RARITY_WEIGHTS: Record<string, number> = {
    Type: 1,
    Gender: 1,
    Age: 1,
    "Hair Style": 1,
    "Facial Feature": 1,
    Eyes: 1,
    Expression: 1,
    Accessory: 1,
    Level: 3,
    "Action Points": 3,
    "Pixel Count": 1,
    Customized: 1,
};

const VALUE_BASED_TRAITS = new Set(["Level", "Action Points"]);

export interface RarityAttribute {
    trait_type: string;
    value: string | number;
    display_type?: string;
}

export interface RarityBreakdown {
    trait_type: string;
    value: string | number;
    count: number;
    frequency: number;
    ic: number;
    weight: number;
    weighted: number;
}

export interface RarityToken {
    id: number;
    name: string;
    attributes: RarityAttribute[];
    traitBreakdown: RarityBreakdown[];
    rarityScore: number;
    rank: number;
    owner: string | null;
    awake?: true;
    agentName?: string;
    agentOrder?: number;
    agentTotal?: number;
}

export interface CollectionSnapshot {
    blockNumber?: string;
    historical?: boolean;
    tokens: RarityToken[];
    byId: Map<number, RarityToken>;
    traitIndex: Record<string, Record<string, number>>;
    burnedIds: Set<number>;
    directBurnCounts: Map<number, number>;
    recursiveBurnCounts: Map<number, number>;
    recursiveBurnHolders: {
        wallets: Array<{
            wallet: string;
            customizedTokensHeld: number;
            totalRecursiveBurnCount: number;
            totalDirectBurnCount: number;
            tokenIds: number[];
        }>;
    };
    updatedAt: number;
    agentTotal: number;
}

let collectionCache: CollectionSnapshot | null = null;
let collectionBuild: Promise<CollectionSnapshot> | null = null;
const historicalCollectionCache = new LRUCache<string, CollectionSnapshot>({
    max: HISTORICAL_RARITY_CACHE_MAX,
    ttl: RARITY_CACHE_TTL_MS,
});
/** Builds that wait or run, by block. */
const historicalBuilds = new Map<string, Promise<CollectionSnapshot>>();
let lastHistoricalBuild: Promise<unknown> = Promise.resolve();
/** The highest block the chain is known to have reached. */
let knownHead = 0n;

function collectionAge(): number {
    return collectionCache ? Date.now() - collectionCache.updatedAt : Infinity;
}

/** One build at a time: anyone who needs a newer collection while one is being built gets that build. */
function buildCollection(): Promise<CollectionSnapshot> {
    collectionBuild ??= getRaritySnapshot(NORMIES_ADDRESS)
        .then((snapshot) => (collectionCache = buildCollectionFromSnapshot(snapshot)))
        .finally(() => {
            collectionBuild = null;
        });
    return collectionBuild;
}

export async function getRarityCollection(): Promise<CollectionSnapshot> {
    const age = collectionAge();
    if (collectionCache && age < RARITY_CACHE_TTL_MS) return collectionCache;

    if (!collectionCache || age >= COLLECTION_MAX_STALE_MS) return buildCollection();
    // Nobody waits for this build: a failure is logged here and the next request starts another.
    if (!collectionBuild) buildCollection().catch((err) => console.error("[ERROR] rarity collection refresh:", err));
    return collectionCache;
}

/** Why the collection at this block cannot be asked for right now, or null. */
export async function historicalBlockError(
    blockNumber: bigint,
): Promise<{ error: string; status: 400 | 503 } | null> {
    if (blockNumber > knownHead) {
        try {
            const head = await publicClient.getBlockNumber();
            if (head > knownHead) knownHead = head;
        } catch (err) {
            // The indexer can still answer without the node.
            console.error("[ERROR] chain head:", err);
            return null;
        }
        if (blockNumber > knownHead + HEAD_MARGIN_BLOCKS) return { error: "blockNumber is not on the chain yet", status: 400 };
    }
    const key = blockNumber.toString();
    if (historicalCollectionCache.has(key) || historicalBuilds.has(key)) return null;
    if (historicalBuilds.size < HISTORICAL_QUEUE_MAX) return null;
    return { error: "Too many past blocks are being read right now. Try again in a moment.", status: 503 };
}

/** Builds one past collection at a time; everyone who asks for the same block gets the same build. */
export async function getHistoricalRarityCollection(blockNumber: bigint): Promise<CollectionSnapshot> {
    const key = blockNumber.toString();
    const cached = historicalCollectionCache.get(key);
    if (cached) return cached;

    let build = historicalBuilds.get(key);
    if (!build) {
        build = lastHistoricalBuild
            .then(() => getRaritySnapshot(NORMIES_ADDRESS, key))
            .then((snapshot) => {
                const value = buildCollectionFromSnapshot(snapshot);
                const settled = blockNumber + SETTLED_BLOCKS <= knownHead;
                historicalCollectionCache.set(key, value, { ttl: settled ? SETTLED_CACHE_TTL_MS : RARITY_CACHE_TTL_MS });
                return value;
            })
            .finally(() => historicalBuilds.delete(key));
        historicalBuilds.set(key, build);
        lastHistoricalBuild = build.catch(() => {});
    }
    return build;
}

function buildCollectionFromSnapshot(snapshot: RaritySnapshotData): CollectionSnapshot {
    const burnedIds = new Set(snapshot.burnedTokenIds.map((id) => Number(id)).filter(Number.isFinite));
    const directBurnCounts = recordToNumberMap(snapshot.burnCounts.direct);
    const recursiveBurnCounts = recordToNumberMap(snapshot.burnCounts.recursive);
    const agents = buildAgentMaps(snapshot.agentBindings);

    const tokens = snapshot.tokens
        .filter((token) => {
            const tokenId = Number(token.tokenId);
            return Number.isInteger(tokenId) && tokenId >= 0 && tokenId < TOTAL_SUPPLY && !burnedIds.has(tokenId);
        })
        .map((token) => buildRarityToken(token, agents));

    calculateRarity(tokens);

    const byId = new Map<number, RarityToken>();
    for (const token of tokens) {
        byId.set(token.id, token);
        if (token.awake && agents.orderById.has(token.id)) {
            token.agentOrder = agents.orderById.get(token.id);
            token.agentTotal = agents.total;
        }
    }

    const value: CollectionSnapshot = {
        blockNumber: snapshot.blockNumber,
        historical: snapshot.historical,
        tokens,
        byId,
        traitIndex: buildTraitIndex(tokens),
        burnedIds,
        directBurnCounts,
        recursiveBurnCounts,
        recursiveBurnHolders: snapshot.recursiveBurnHolders,
        updatedAt: Date.now(),
        agentTotal: agents.total,
    };

    return value;
}

export async function listRarityNormies(params: URLSearchParams) {
    const collection = await getRarityCollection();
    return listRarityNormiesFromCollection(collection, params, true);
}

export async function listHistoricalRarityNormies(blockNumber: bigint, params: URLSearchParams) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    return listRarityNormiesFromCollection(collection, params, false);
}

function listRarityNormiesFromCollection(
    collection: CollectionSnapshot,
    params: URLSearchParams,
    includeListings: boolean,
) {
    const listings = includeListings ? getListingSnapshot() : new Map<number, RarityListing>();
    const typeFloors = getTypeFloors(collection.tokens, listings);
    const floorPrice = getFloorPrice(listings);
    const { sort, order } = parseSort(params);

    let items = [...collection.tokens];
    const search = (params.get("search") ?? "").trim().toLowerCase();
    if (search) {
        items = items.filter((token) => String(token.id).includes(search) || token.name.toLowerCase().includes(search));
    }

    if (params.get("listed") === "1") items = items.filter((token) => listings.has(token.id));
    if (params.get("underpriced") === "1") {
        items = items.filter((token) => {
            const listing = listings.get(token.id);
            if (!listing) return false;
            const fair = getFairValue(token, collection, floorPrice, typeFloors);
            return fair !== null && listing.priceEth < fair;
        });
    }
    if (params.get("the100") === "1") items = items.filter((token) => THE100.has(token.id));
    if (params.get("awake") === "1") items = items.filter((token) => token.awake);

    const pxTier = params.get("px_tier");
    if (pxTier) {
        const tiers = new Set(pxTier.split(","));
        items = items.filter((token) => {
            const pixels = Number(attributeValue(token, "Pixel Count"));
            return (
                (tiers.has("low") && pixels <= 490) ||
                (tiers.has("mid") && pixels >= 491 && pixels <= 890) ||
                (tiers.has("high") && pixels >= 891)
            );
        });
    }

    const walletIds = params.get("wallet_ids");
    if (walletIds) {
        const ids = new Set(walletIds.split(",").filter((id) => /^\d{1,4}$/.test(id.trim())).map(Number));
        items = items.filter((token) => ids.has(token.id));
    }

    const traitFilters = parseTraitFilters(params);
    if (traitFilters.length > 0) items = items.filter((token) => traitFilters.every((matches) => matches(token)));
    items.sort(sorter(sort, order, listings));

    const page = Math.max(1, Number(params.get("page") ?? 1) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.get("limit") ?? 60) || 60));
    const total = items.length;
    const totalPages = Math.ceil(total / limit);
    const start = (page - 1) * limit;

    return {
        blockNumber: collection.blockNumber,
        historical: collection.historical,
        items: items.slice(start, start + limit).map((token) => slimToken(token, collection, listings, floorPrice, typeFloors)),
        total,
        page,
        limit,
        totalPages,
        floorPrice,
        typeFloors,
    };
}

export async function getRarityNormie(tokenId: number) {
    const collection = await getRarityCollection();
    if (collection.burnedIds.has(tokenId)) return { status: 410 as const, body: { error: "Token is burned" } };

    const token = collection.byId.get(tokenId);
    if (!token) return { status: 404 as const, body: { error: "Not indexed yet" } };

    const listings = getListingSnapshot();
    const typeFloors = getTypeFloors(collection.tokens, listings);
    const floorPrice = getFloorPrice(listings);
    return { status: 200 as const, body: detailToken(token, collection, listings, floorPrice, typeFloors) };
}

export async function getHistoricalRarityNormie(blockNumber: bigint, tokenId: number) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    if (collection.burnedIds.has(tokenId)) {
        return {
            status: 410 as const,
            body: { error: "Token was burned at this block", blockNumber: collection.blockNumber, historical: true },
        };
    }

    const token = collection.byId.get(tokenId);
    if (!token) {
        return {
            status: 404 as const,
            body: { error: "Not indexed at this block", blockNumber: collection.blockNumber, historical: true },
        };
    }

    const listings = new Map<number, RarityListing>();
    return {
        status: 200 as const,
        body: detailToken(token, collection, listings, null, {}),
    };
}

export async function refreshRarityNormie(tokenId: number) {
    if (collectionAge() >= REFRESH_MIN_AGE_MS) await buildCollection();
    return getRarityNormie(tokenId);
}

export async function getRarityPersona(tokenId: number) {
    const collection = await getRarityCollection();
    const token = collection.byId.get(tokenId);
    if (!token?.awake) return { status: 404 as const, body: { error: "Not an awake agent" } };

    const persona = await buildLivePersona(tokenId);
    return {
        status: 200 as const,
        body: {
            tokenId: String(tokenId),
            name: persona.name,
            type: persona.type,
            tagline: persona.tagline,
            backstory: persona.backstory,
            greeting: persona.greeting,
            personalityTraits: persona.personalityTraits,
            communicationStyle: persona.communicationStyle,
            quirks: persona.quirks,
            systemPrompt: persona.systemPrompt,
            agentOrder: token.agentOrder,
            agentTotal: token.agentTotal,
        },
    };
}

export async function getRarityTraits() {
    const collection = await getRarityCollection();
    return traitsFromCollection(collection);
}

export async function getHistoricalRarityTraits(blockNumber: bigint) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    return {
        blockNumber: collection.blockNumber,
        historical: true,
        traits: traitsFromCollection(collection),
    };
}

function traitsFromCollection(collection: CollectionSnapshot) {
    const result: Record<string, Array<{ value: string; count: number }>> = {};
    for (const [traitType, values] of Object.entries(collection.traitIndex)) {
        result[traitType] = Object.entries(values)
            .map(([value, count]) => ({ value, count }))
            .sort((a, b) => b.count - a.count);
    }
    return result;
}

export async function getRarityStats() {
    const collection = await getRarityCollection();
    const listingStatus = getListingsStatus();
    const live = TOTAL_SUPPLY - collection.burnedIds.size;
    return {
        fetched: collection.tokens.length,
        total: live,
        burned: collection.burnedIds.size,
        supply: TOTAL_SUPPLY,
        progress: live > 0 ? Math.round((collection.tokens.length / live) * 10_000) / 100 : 0,
        running: false,
        lastSaved: new Date(collection.updatedAt).toISOString(),
        weights: RARITY_WEIGHTS,
        listed: listingStatus.listed,
        openseaConnected: listingStatus.openseaConnected,
        floorPrice: listingStatus.floorPrice,
        awake: collection.agentTotal,
    };
}

export async function getHistoricalRarityStats(blockNumber: bigint) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    const live = TOTAL_SUPPLY - collection.burnedIds.size;
    return {
        blockNumber: collection.blockNumber,
        historical: true,
        fetched: collection.tokens.length,
        total: live,
        burned: collection.burnedIds.size,
        supply: TOTAL_SUPPLY,
        progress: live > 0 ? Math.round((collection.tokens.length / live) * 10_000) / 100 : 0,
        running: false,
        lastSaved: new Date(collection.updatedAt).toISOString(),
        weights: RARITY_WEIGHTS,
        listed: 0,
        openseaConnected: false,
        floorPrice: null,
        awake: collection.agentTotal,
    };
}

export async function getRarityHolder(address: string) {
    const collection = await getRarityCollection();
    const normalized = address.toLowerCase();
    const tokenIds = collection.tokens
        .filter((token) => token.owner?.toLowerCase() === normalized)
        .map((token) => token.id)
        .sort((a, b) => a - b);
    return { address: normalized, tokenIds };
}

export async function getHistoricalRarityHolder(blockNumber: bigint, address: string) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    const normalized = address.toLowerCase();
    const tokenIds = collection.tokens
        .filter((token) => token.owner?.toLowerCase() === normalized)
        .map((token) => token.id)
        .sort((a, b) => a - b);
    return { blockNumber: collection.blockNumber, historical: true, address: normalized, tokenIds };
}

export async function getRecursiveBurnHolders(limit: number, wallet?: string) {
    const collection = await getRarityCollection();
    return recursiveBurnHoldersFromCollection(collection, limit, wallet);
}

export async function getHistoricalRecursiveBurnHolders(blockNumber: bigint, limit: number, wallet?: string) {
    const collection = await getHistoricalRarityCollection(blockNumber);
    return recursiveBurnHoldersFromCollection(collection, limit, wallet);
}

function recursiveBurnHoldersFromCollection(collection: CollectionSnapshot, limit: number, wallet?: string) {
    if (wallet) {
        const entry = collection.recursiveBurnHolders.wallets.find((item) => item.wallet === wallet.toLowerCase()) ?? null;
        return { blockNumber: collection.blockNumber, historical: collection.historical, updatedAt: collection.updatedAt, wallet: entry };
    }
    return {
        blockNumber: collection.blockNumber,
        historical: collection.historical,
        updatedAt: collection.updatedAt,
        totalWallets: collection.recursiveBurnHolders.wallets.length,
        items: collection.recursiveBurnHolders.wallets.slice(0, limit),
    };
}

function buildRarityToken(token: RaritySnapshotToken, agents: ReturnType<typeof buildAgentMaps>): RarityToken {
    const tokenId = Number(token.tokenId);
    const original = decodeTraits(token.traitsHex).attributes;
    const identityRecord = attributesToRecord(original);
    const canvasInfo = canvasSummary(token);
    const attributes = activeBaseAttributes(token, original);

    attributes.push({ display_type: "number", trait_type: "Level", value: canvasInfo.level });
    if (token.legendaryCanvas?.isLegendary && token.legendaryCanvas.artistName) {
        attributes.push({ trait_type: "Legendary Canvas", value: token.legendaryCanvas.artistName });
    }
    attributes.push({ display_type: "number", trait_type: "Pixel Count", value: displayPixelCount(token) });
    attributes.push({ display_type: "number", trait_type: "Action Points", value: canvasInfo.actionPoints });
    attributes.push({ trait_type: "Customized", value: canvasInfo.customized ? "Yes" : "No" });
    const gridSize = token.canvas?.gridSize ?? 40;
    attributes.push({ trait_type: "Canvas Size", value: `${gridSize}x${gridSize}` });
    attributes.push({ trait_type: "Blank Canvas", value: token.canvas?.baseCleared ? "Yes" : "No" });

    const agent = agents.byId.get(tokenId);
    const rarityToken: RarityToken = {
        id: tokenId,
        name: `Normie #${tokenId}`,
        attributes,
        traitBreakdown: [],
        rarityScore: 0,
        rank: 0,
        owner: token.owner,
    };

    if (agent) {
        const persona = generatePersona(
            BigInt(tokenId),
            { attributes: identityRecord },
            { customized: false, level: 1, actionPoints: 0, transformationCount: 0 },
            null,
            [],
        );
        rarityToken.awake = true;
        rarityToken.agentName = persona.name;
    }

    return rarityToken;
}

function activeBaseAttributes(token: RaritySnapshotToken, original: RarityAttribute[]): RarityAttribute[] {
    if (token.zombie?.isZombie && token.zombie.attributesJson) {
        try {
            return parseZombieAttributes(token.zombie.attributesJson);
        } catch {
            return [...original];
        }
    }
    return [...original];
}

function canvasSummary(token: RaritySnapshotToken): { actionPoints: number; level: number; customized: boolean } {
    const actionPoints = token.canvas ? Number(BigInt(token.canvas.actionPoints)) : 0;
    return {
        actionPoints,
        level: Math.floor(actionPoints / 10) + 1,
        customized: token.canvas?.customized ?? false,
    };
}

function displayPixelCount(token: RaritySnapshotToken): number {
    if (typeof token.displayPixelCount === "number" && Number.isFinite(token.displayPixelCount)) {
        return token.displayPixelCount;
    }

    // Pixel Count is a rarity trait derived from the ORIGINAL minted bitmap.
    // Canvas customizations (latestTransformBitmap) must NOT be composited in:
    // editing a Normie never changes its rarity-relevant pixel count, and doing
    // so also distorts the collection-wide pixel-count distribution (and thus
    // every token's score). Zombies use their zombie base bitmap, also uncomposited.
    if (token.zombie?.isZombie && token.zombie.bitmap) {
        return countPixels(hexToBytes(token.zombie.bitmap));
    }
    return countPixels(hexToBytes(token.rawImageData));
}

function buildAgentMaps(bindings: AgentBindingData[]) {
    const sorted = [...bindings].sort((a, b) => Number(BigInt(a.timestamp) - BigInt(b.timestamp)) || Number(BigInt(a.tokenId) - BigInt(b.tokenId)));
    const byId = new Map<number, AgentBindingData>();
    const orderById = new Map<number, number>();
    sorted.forEach((binding, index) => {
        const tokenId = Number(binding.tokenId);
        if (!Number.isInteger(tokenId)) return;
        byId.set(tokenId, binding);
        orderById.set(tokenId, index + 1);
    });
    return { byId, orderById, total: byId.size };
}

function calculateRarity(tokens: RarityToken[]): void {
    if (tokens.length === 0) return;

    const total = tokens.length;
    const counts = buildTraitIndex(tokens);
    const numericMax: Record<string, number> = {};
    const numericMin: Record<string, number> = {};

    for (const token of tokens) {
        for (const attr of token.attributes) {
            const traitType = attr.trait_type;
            if (!VALUE_BASED_TRAITS.has(traitType)) continue;
            const num = Number(attr.value);
            if (Number.isNaN(num)) continue;
            numericMax[traitType] = Math.max(numericMax[traitType] ?? -Infinity, num);
            numericMin[traitType] = Math.min(numericMin[traitType] ?? Infinity, num);
        }
    }

    const maxIC = Math.log2(total);
    for (const token of tokens) {
        let score = 0;
        const breakdown: RarityBreakdown[] = [];
        for (const attr of token.attributes) {
            const traitType = attr.trait_type;
            const value = String(attr.value);
            const count = counts[traitType]?.[value] ?? 0;
            const frequency = count / total;
            const weight = RARITY_WEIGHTS[traitType] ?? 1;

            let ic: number;
            if (VALUE_BASED_TRAITS.has(traitType) && numericMax[traitType] !== undefined) {
                const num = Number(attr.value);
                const range = numericMax[traitType] - numericMin[traitType];
                const normalized = range > 0 ? (num - numericMin[traitType]) / range : 1;
                ic = normalized * maxIC;
            } else {
                ic = -Math.log2(frequency);
            }
            const weighted = ic * weight;
            score += weighted;
            breakdown.push({
                trait_type: traitType,
                value: attr.value,
                count,
                frequency: Math.round(frequency * 10_000) / 100,
                ic: Math.round(ic * 100) / 100,
                weight,
                weighted: Math.round(weighted * 100) / 100,
            });
        }
        token.rarityScore = Math.round(score * 100) / 100;
        token.traitBreakdown = breakdown;
    }

    tokens.sort((a, b) => b.rarityScore - a.rarityScore);
    tokens.forEach((token, index) => {
        token.rank = index + 1;
    });
}

function buildTraitIndex(tokens: RarityToken[]): Record<string, Record<string, number>> {
    const counts: Record<string, Record<string, number>> = {};
    for (const token of tokens) {
        for (const attr of token.attributes) {
            const traitType = attr.trait_type;
            const value = String(attr.value);
            counts[traitType] ??= {};
            counts[traitType][value] = (counts[traitType][value] ?? 0) + 1;
        }
    }
    return counts;
}

function attributesToRecord(attributes: RarityAttribute[]): Record<string, string> {
    const record: Record<string, string> = {};
    for (const attr of attributes) record[attr.trait_type] = String(attr.value);
    return record;
}

function recordToNumberMap(record: Record<string, number>): Map<number, number> {
    const map = new Map<number, number>();
    for (const [tokenId, count] of Object.entries(record)) {
        const id = Number(tokenId);
        if (Number.isInteger(id)) map.set(id, count);
    }
    return map;
}

function parseSort(params: URLSearchParams): { sort: string; order: 1 | -1 } {
    const raw = params.get("sort") ?? "rank";
    const [sort, inlineOrder] = raw.split("|");
    const orderRaw = inlineOrder ?? params.get("order") ?? "asc";
    return { sort: sort || "rank", order: orderRaw === "desc" ? -1 : 1 };
}

/** Every trait with a value filter and a min and max comes to fewer than this. */
export const MAX_TRAIT_FILTERS = 40;

/** The different `trait_*` filters of a request; a repeated one changes nothing. */
function traitParams(params: URLSearchParams): Map<string, [key: string, val: string]> {
    const filters = new Map<string, [string, string]>();
    for (const [key, val] of params) {
        if (val && key.startsWith("trait_")) filters.set(`${key}=${val}`, [key, val]);
    }
    return filters;
}

export function hasTooManyTraitFilters(params: URLSearchParams): boolean {
    return traitParams(params).size > MAX_TRAIT_FILTERS;
}

function parseTraitFilters(params: URLSearchParams): Array<(token: RarityToken) => boolean> {
    return [...traitParams(params).values()].map(([key, val]) => {
        if (key.endsWith("_min")) {
            const traitType = key.slice(6, -4).replace(/_/g, " ");
            const minVal = Number.parseFloat(val);
            return (token) => Number(attributeValue(token, traitType)) >= minVal;
        }
        if (key.endsWith("_max")) {
            const traitType = key.slice(6, -4).replace(/_/g, " ");
            const maxVal = Number.parseFloat(val);
            return (token) => Number(attributeValue(token, traitType)) <= maxVal;
        }
        const traitType = key.slice(6).replace(/_/g, " ");
        const allowed = new Set(val.split(",").map((item) => item.trim()));
        return (token) => {
            const attr = attributeValue(token, traitType);
            return attr !== undefined && allowed.has(String(attr));
        };
    });
}

function sorter(sort: string, order: 1 | -1, listings: Map<number, RarityListing>) {
    const getAttr = (token: RarityToken, trait: string) => Number(attributeValue(token, trait)) || 0;
    /** In the asked order, with the Normies that have no such value last in both orders. */
    const missingLast = (a: number | undefined, b: number | undefined) => {
        if (a === undefined || b === undefined) return Number(a === undefined) - Number(b === undefined);
        return (a - b) * order;
    };
    return (a: RarityToken, b: RarityToken) => {
        if (sort === "id") return (a.id - b.id) * order;
        if (sort === "score") return (a.rarityScore - b.rarityScore) * order;
        if (sort === "level") return (getAttr(a, "Level") - getAttr(b, "Level")) * order;
        if (sort === "action_points") return (getAttr(a, "Action Points") - getAttr(b, "Action Points")) * order;
        if (sort === "pixel_count") return (getAttr(a, "Pixel Count") - getAttr(b, "Pixel Count")) * order;
        if (sort === "price") {
            return missingLast(listings.get(a.id)?.priceEth, listings.get(b.id)?.priceEth) || a.rank - b.rank;
        }
        if (sort === "awake_registered") return missingLast(a.agentOrder, b.agentOrder) || a.rank - b.rank;
        return (a.rank - b.rank) * order;
    };
}

/** Each token's attributes by lowercase trait type. Kept beside the token, whose own fields go out in responses. */
const attributeMaps = new WeakMap<RarityToken, Map<string, string | number>>();

function attributeValue(token: RarityToken, traitType: string): string | number | undefined {
    let values = attributeMaps.get(token);
    if (!values) {
        values = new Map();
        for (const { trait_type, value } of token.attributes) {
            const key = trait_type.toLowerCase();
            if (!values.has(key)) values.set(key, value);
        }
        attributeMaps.set(token, values);
    }
    return values.get(traitType.toLowerCase());
}

function getFloorPrice(listings: Map<number, RarityListing>): number | null {
    let min = Infinity;
    for (const listing of listings.values()) {
        if (Number.isFinite(listing.priceEth) && listing.priceEth < min) min = listing.priceEth;
    }
    return Number.isFinite(min) ? min : null;
}

function getTypeFloors(tokens: RarityToken[], listings: Map<number, RarityListing>): Record<string, number> {
    const floors: Record<string, number> = {};
    const byId = new Map(tokens.map((token) => [token.id, token]));
    for (const [tokenId, listing] of listings) {
        const token = byId.get(tokenId);
        if (!token) continue;
        const type = attributeValue(token, "Type");
        if (!type) continue;
        const key = String(type);
        if (!floors[key] || listing.priceEth < floors[key]) floors[key] = listing.priceEth;
    }
    return floors;
}

function getFairValue(
    token: RarityToken,
    collection: CollectionSnapshot,
    floorPrice: number | null,
    typeFloors: Record<string, number>,
): number | null {
    if (!floorPrice) return null;
    const burnCount = collection.recursiveBurnCounts.get(token.id) ?? 0;
    const type = attributeValue(token, "Type");
    const typeFloor = type ? typeFloors[String(type)] ?? 0 : 0;
    if (burnCount <= 0 && !typeFloor) return null;
    return Math.round((burnCount * floorPrice + typeFloor) * 10_000) / 10_000;
}

function slimToken(
    token: RarityToken,
    collection: CollectionSnapshot,
    listings: Map<number, RarityListing>,
    floorPrice: number | null,
    typeFloors: Record<string, number>,
) {
    const item: Record<string, unknown> = {
        id: token.id,
        name: token.name,
        rank: token.rank,
        rarityScore: token.rarityScore,
        attributes: token.attributes,
    };
    const listing = listings.get(token.id);
    if (listing) item.listing = listing;
    const burnCount = collection.recursiveBurnCounts.get(token.id) ?? 0;
    if (burnCount > 0) item.burnCount = burnCount;
    const fairValue = getFairValue(token, collection, floorPrice, typeFloors);
    if (fairValue !== null) item.fairValue = fairValue;
    if (listing && fairValue !== null) item.underpriced = listing.priceEth < fairValue;
    if (token.awake) {
        item.awake = true;
        if (token.agentName) item.agentName = token.agentName;
    }
    return item;
}

function detailToken(
    token: RarityToken,
    collection: CollectionSnapshot,
    listings: Map<number, RarityListing>,
    floorPrice: number | null,
    typeFloors: Record<string, number>,
) {
    const item = {
        ...token,
        openseaUrl: `${OPENSEA_ITEM_URL}/${token.id}`,
    } as Record<string, unknown>;
    if (collection.blockNumber) item.blockNumber = collection.blockNumber;
    if (collection.historical) item.historical = true;
    const listing = listings.get(token.id);
    if (listing) item.listing = listing;
    const burnCount = collection.recursiveBurnCounts.get(token.id) ?? 0;
    if (burnCount > 0) item.burnCount = burnCount;
    const directBurnCount = collection.directBurnCounts.get(token.id) ?? 0;
    if (directBurnCount > 0) item.directBurnCount = directBurnCount;
    const type = attributeValue(token, "Type");
    if (type && typeFloors[String(type)]) item.typeFloor = typeFloors[String(type)];
    const fairValue = getFairValue(token, collection, floorPrice, typeFloors);
    if (fairValue !== null) item.fairValue = fairValue;
    if (listing && fairValue !== null) item.underpriced = listing.priceEth < fairValue;
    return item;
}
