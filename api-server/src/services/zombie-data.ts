import { hexToBytes } from "viem";
import { countPixels } from "../lib/traits.js";
import { composite, emptyBitmap, fitToGrid, gridSizeFromLength } from "../lib/bitmap.js";
import type { MetadataAttribute } from "../lib/metadata.js";
import { ZOMBIE_ENABLED } from "../config.js";
import { getCanvasInfo, getTransformData, warmCanvasInfo } from "./canvas-data.js";
import { publicClient } from "./chain.js";
import { getImageData, warmTokenData } from "./token-data.js";
import {
    getIndexedZombieConversions,
    getIndexedZombieConversionsForToken,
    getIndexedZombieConversionsForWallet,
    getIndexedZombieState,
    getIndexedZombieStateBatch,
    getIndexedZombieStatus,
    type IndexedZombieConversion,
    type IndexedZombieState,
    type IndexedZombieStatus,
} from "./ponder-data.js";
import { zombieBitmapCache, zombieInfoCache, type ZombieInfo } from "./cache.js";

export async function getZombieInfo(tokenId: number): Promise<ZombieInfo> {
    if (!ZOMBIE_ENABLED) return emptyZombieInfo(tokenId);

    const cached = zombieInfoCache.get(tokenId);
    if (cached) return cached;

    return hydrateZombieCaches(tokenId, await getIndexedZombieState(tokenId));
}

function hydrateZombieCaches(tokenId: number, state: IndexedZombieState): ZombieInfo {
    const info: ZombieInfo = {
        tokenId: state.tokenId,
        isZombie: state.isZombie,
        poolIndex: state.poolIndex,
        bitmap: state.bitmap,
        attributesJson: state.attributesJson,
        qualifyingWallet: state.qualifyingWallet,
        commitId: state.commitId,
        blockNumber: state.blockNumber,
        timestamp: state.timestamp,
        txHash: state.txHash,
    };
    zombieInfoCache.set(tokenId, info);
    if (info.bitmap) zombieBitmapCache.set(tokenId, hexToBytes(info.bitmap));
    return info;
}

/** Reads the Zombie state that is not cached yet in one request, for whoever is about to need many tokens. */
async function warmZombieInfo(tokenIds: number[]): Promise<void> {
    if (!ZOMBIE_ENABLED) return;
    const missing = tokenIds.filter((tokenId) => !zombieInfoCache.has(tokenId));
    if (missing.length === 0) return;
    for (const state of Object.values(await getIndexedZombieStateBatch(missing))) {
        hydrateZombieCaches(Number(state.tokenId), state);
    }
}

export async function getZombieBitmap(tokenId: number): Promise<Uint8Array> {
    const cached = zombieBitmapCache.get(tokenId);
    if (cached) return cached;

    const info = await getZombieInfo(tokenId);
    if (!info.isZombie || !info.bitmap) {
        throw new Error(`Token ${tokenId} is not a zombie`);
    }
    const bytes = hexToBytes(info.bitmap);
    zombieBitmapCache.set(tokenId, bytes);
    return bytes;
}

/** The token's own art, whatever the Canvas does with it: the zombie bitmap, or the original. */
async function getBaseArt(tokenId: number): Promise<Uint8Array> {
    const info = await getZombieInfo(tokenId);
    if (info.isZombie) return getZombieBitmap(tokenId);
    return getImageData(tokenId);
}

/** The art the overlay is drawn on: nothing at all on a blank canvas, like the renderer. */
export async function getActiveBaseImageData(tokenId: number): Promise<Uint8Array> {
    const canvasInfo = await getCanvasInfo(tokenId);
    return canvasInfo.baseCleared ? emptyBitmap(canvasInfo.gridSize) : getBaseArt(tokenId);
}

/**
 * Base image as it stood at a given block: the zombie bitmap if the token had
 * already converted by `blockNumber`, otherwise the original mint art.
 *
 * The renderer always composites a transform layer onto the *active* base, so a
 * transform recorded after conversion is a diff from the zombie bitmap, while
 * one recorded before conversion is a diff from the original art. History
 * endpoints need this per-version base to reconstruct each version faithfully —
 * compositing every version onto the original art corrupts zombie-era edits.
 *
 * `txHash` (the version's transaction) settles the order when both are in one block.
 */
export async function getBaseImageDataAtBlock(tokenId: number, blockNumber: bigint, txHash: string): Promise<Uint8Array> {
    const info = await getZombieInfo(tokenId);
    if (!info.isZombie || info.blockNumber === null) return getImageData(tokenId);
    const convertedAt = BigInt(info.blockNumber);
    const before =
        blockNumber < convertedAt ||
        (blockNumber === convertedAt && info.txHash !== null && (await ranBefore(txHash as `0x${string}`, info.txHash)));
    return before ? getImageData(tokenId) : getZombieBitmap(tokenId);
}

/** Whether transaction `a` came before `b` in the block they share. False when the chain cannot be asked. */
async function ranBefore(a: `0x${string}`, b: `0x${string}`): Promise<boolean> {
    if (a === b) return false;
    try {
        const [first, second] = await Promise.all([a, b].map((hash) => publicClient.getTransactionReceipt({ hash })));
        return first.transactionIndex < second.transactionIndex;
    } catch (err) {
        console.error(`[ERROR] order of ${a} and ${b}:`, err);
        return false;
    }
}

/**
 * The image as rendered on-chain: the base art (zombie or original, 40x40)
 * embedded centred into the token's grid, dropped entirely for a blank canvas,
 * with the overlay XOR'd on top when one is stored.
 */
export async function getActiveImageData(tokenId: number): Promise<Uint8Array> {
    const [rawBase] = await Promise.all([getBaseArt(tokenId), getCanvasInfo(tokenId)]);
    // Asked again now that the base is here: the grid size then belongs to the overlay read below, also when the
    // canvas was enlarged while the base was on its way.
    const canvasInfo = await getCanvasInfo(tokenId);
    const base = canvasInfo.baseCleared
        ? emptyBitmap(canvasInfo.gridSize)
        : fitToGrid(rawBase, canvasInfo.gridSize);
    if (!canvasInfo.hasOverlay) return base;

    const transform = await getTransformData(tokenId);
    return composite(fitToGrid(base, gridSizeFromLength(transform.length)), transform);
}

/** Has the caches ready for getActiveImageData on all of these tokens: three requests, not three per token. */
export async function warmActiveImageData(tokenIds: number[]): Promise<void> {
    await Promise.all([warmZombieInfo(tokenIds), warmCanvasInfo(tokenIds), warmTokenData(tokenIds)]);
}

export async function getZombieAttributes(tokenId: number): Promise<MetadataAttribute[]> {
    const info = await getZombieInfo(tokenId);
    if (!info.isZombie || !info.attributesJson) return [];
    return parseZombieAttributes(info.attributesJson);
}

export function parseZombieAttributes(fragment: string): MetadataAttribute[] {
    const parsed = JSON.parse(`[${fragment}]`) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item): MetadataAttribute[] => {
        if (!item || typeof item !== "object") return [];
        const record = item as Record<string, unknown>;
        if (typeof record.trait_type !== "string") return [];
        const value = record.value;
        if (typeof value !== "string" && typeof value !== "number") return [];
        const displayType = typeof record.display_type === "string" ? record.display_type : undefined;
        return [{ trait_type: record.trait_type, value, display_type: displayType }];
    });
}

export async function getZombieDisplayPixelCount(tokenId: number): Promise<number> {
    const imageData = await getActiveImageData(tokenId);
    return countPixels(imageData);
}

export async function getZombieConversions(
    limit = 50,
    offset = 0,
): Promise<IndexedZombieConversion[]> {
    if (!ZOMBIE_ENABLED) return [];
    return getIndexedZombieConversions(limit, offset);
}

export async function getZombieConversionsForWallet(
    address: string,
    limit = 50,
    offset = 0,
): Promise<IndexedZombieConversion[]> {
    if (!ZOMBIE_ENABLED) return [];
    return getIndexedZombieConversionsForWallet(address, limit, offset);
}

export async function getZombieConversionsForToken(tokenId: number): Promise<IndexedZombieConversion[]> {
    if (!ZOMBIE_ENABLED) return [];
    return getIndexedZombieConversionsForToken(tokenId);
}

export async function getZombieStatus(): Promise<IndexedZombieStatus> {
    if (!ZOMBIE_ENABLED) {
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
    return getIndexedZombieStatus();
}

function emptyZombieInfo(tokenId: number): ZombieInfo {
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

