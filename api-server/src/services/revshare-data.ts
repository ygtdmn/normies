import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { LRUCache } from "lru-cache";
import { parseAbi } from "viem";
import {
    CANVAS_STORAGE_V2_ADDRESS,
    CANVAS_V2_ADDRESS,
    MARKET_ADDRESS,
    MARKET_CACHE_TTL_MS,
    REVENUE_POOL_ADDRESS,
    REVSHARE_DIR,
    ROYALTY_SPLITTER_ADDRESS,
} from "../config.js";
import type { EpochFile } from "../revshare/index.js";
import { REVSHARE_CONFIG } from "../revshare/index.js";
import { scoreWallet, type ScoreBreakdown, type WalletState } from "../revshare/index.js";
import { publicClient } from "./chain.js";
import { ponderFetch } from "./ponder-data.js";

// ──────────────────────────────────────────────
//  Revenue share reads. Live scores come from the indexer's state snapshot and
//  are a PROJECTION: what an epoch actually pays is computed from RPC state at
//  sampled blocks (src/revshare/build.ts) and published as an epoch file.
// ──────────────────────────────────────────────

const LIVE_TTL_MS = 60_000;
const poolAbi = parseAbi([
    "function outstanding() view returns (uint256)",
    "function claimWindow() view returns (uint64)",
    "function paused() view returns (bool)",
    "function nextEpochId() view returns (uint256)",
    "function weth() view returns (address)",
    "function cursorToBlock() view returns (uint64)",
]);
const splitterAbi = parseAbi(["function poolBps() view returns (uint16)"]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)"]);

export interface IndexedEpoch {
    epochId: string;
    root: string;
    amount: string;
    claimed: string;
    claims: number;
    fromBlock: string;
    toBlock: string;
    claimableAt: string;
    sweepableAt: string;
    configHash: string;
    dataURI: string;
    status: "posted" | "cancelled" | "swept";
    sweptAmount: string | null;
    blockNumber: string;
    timestamp: string;
    txHash: string;
    /** Money that came in over [fromBlock, toBlock]. Missing on an indexer that predates it. */
    sources?: {
        market: { fills: number; volumeWei: string; feesWei: string; toPoolWei: string };
        royalties: { releases: number; toPoolWei: string; toTeamWei: string };
    };
}

export interface IndexedClaim {
    id: string;
    epochId: string;
    index: string;
    account: string;
    amount: string;
    blockNumber: string;
    timestamp: string;
    txHash: string;
}

interface StateResponse {
    owners: [string, string][];
    tokens: [string, string][];
    balances: [string, string][];
    listings: [string, number][];
    /** [tokenId, Arena balance]. Missing from an indexer that predates it. */
    arena?: [string, string][];
}

interface LiveScores {
    at: number;
    wallets: Map<string, { state: WalletState; breakdown: ScoreBreakdown }>;
    totalScore: bigint;
}

let live: LiveScores | null = null;
let liveInFlight: Promise<LiveScores> | null = null;
async function excludedAddresses(): Promise<Set<string>> {
    const own = [
        MARKET_ADDRESS,
        REVENUE_POOL_ADDRESS,
        CANVAS_V2_ADDRESS,
        CANVAS_STORAGE_V2_ADDRESS,
        ROYALTY_SPLITTER_ADDRESS,
        REVSHARE_CONFIG.arenaStorage,
    ];
    return new Set([...REVSHARE_CONFIG.excluded, ...own.filter(Boolean).map((a) => (a as string).toLowerCase())]);
}

async function computeLive(): Promise<LiveScores> {
    const [state, excluded] = await Promise.all([ponderFetch<StateResponse>("/revshare/state"), excludedAddresses()]);
    const states = new Map<string, WalletState>();
    const wallet = (address: string) => {
        const key = address.toLowerCase();
        let w = states.get(key);
        if (!w) {
            w = { address: key, tokens: 0, pixels: 0n };
            states.set(key, w);
        }
        return w;
    };
    const attached = new Map(state.tokens.map(([id, amount]) => [id, BigInt(amount)]));
    // Arena balances follow the Normie, so they count for its holder (as in the epoch snapshot, config version 5).
    const arena = REVSHARE_CONFIG.arenaStorage ? new Map((state.arena ?? []).map(([id, amount]) => [id, BigInt(amount)])) : new Map<string, bigint>();
    for (const [tokenId, owner] of state.owners) {
        const w = wallet(owner);
        w.tokens += 1;
        w.pixels += (attached.get(tokenId) ?? 0n) + (arena.get(tokenId) ?? 0n);
    }
    for (const [address, balance] of state.balances) wallet(address).pixels += BigInt(balance);
    for (const [seller, remaining] of state.listings) wallet(seller).pixels += BigInt(remaining);

    const wallets = new Map<string, { state: WalletState; breakdown: ScoreBreakdown }>();
    let totalScore = 0n;
    for (const [address, walletState] of states) {
        if (excluded.has(address)) continue;
        const breakdown = scoreWallet(walletState);
        if (breakdown.score === 0n) continue;
        wallets.set(address, { state: walletState, breakdown });
        totalScore += breakdown.score;
    }
    return { at: Date.now(), wallets, totalScore };
}

/** Every scoring wallet, cached for a minute; concurrent callers share one computation. */
export async function getLiveScores(): Promise<LiveScores> {
    if (live && Date.now() - live.at < LIVE_TTL_MS) return live;
    if (!liveInFlight) {
        liveInFlight = computeLive()
            .then((result) => {
                live = result;
                return result;
            })
            .finally(() => {
                liveInFlight = null;
            });
    }
    return liveInFlight;
}

/** Fetched epoch files by epoch id; `file` is null when it is not published. */
const epochFiles = new LRUCache<string, { file: EpochFile | null }>({ max: 500 });
const FOUND_TTL_MS = 10 * 60_000;
const MISSING_TTL_MS = 60_000;

/** Parsed files of REVSHARE_DIR (about 2 MB each), with the version on disk each one was read from. */
const localEpochFiles = new LRUCache<string, { version: string; file: EpochFile | null }>({ max: 50 });

const isEpochFile = (data: EpochFile | null, epochId: string) => data?.epochId === epochId && Array.isArray(data.leaves);

/**
 * An epoch's payout table. A local file in REVSHARE_DIR wins (the job's own server, or a dev machine), and is read
 * again only when it has changed; otherwise it is read from the job's folder on the indexer host
 * (/revshare-epochs/<id>.json, with the indexer secret). /revshare/files/<id>.json serves it publicly, which is the
 * epoch's on-chain dataURI. Callers still compare its root with the indexed epoch.
 */
export async function loadEpochFile(epochId: string): Promise<EpochFile | null> {
    if (!/^\d{1,9}$/.test(epochId)) return null;
    const path = join(REVSHARE_DIR, "epochs", `${epochId}.json`);
    if (existsSync(path)) {
        try {
            const { ino, mtimeMs, size } = statSync(path);
            const version = `${ino}-${mtimeMs}-${size}`;
            const known = localEpochFiles.get(epochId);
            if (known?.version === version) return known.file;
            const parsed = JSON.parse(readFileSync(path, "utf8")) as EpochFile;
            const file = isEpochFile(parsed, epochId) ? parsed : null;
            localEpochFiles.set(epochId, { version, file });
            return file;
        } catch {
            return null;
        }
    }
    const cached = epochFiles.get(epochId);
    if (cached) return cached.file;
    let file: EpochFile | null = null;
    try {
        const parsed = await ponderFetch<EpochFile>(`/revshare-epochs/${epochId}.json`);
        if (isEpochFile(parsed, epochId)) file = parsed;
    } catch {
        // Not there (404) or unreachable right now: treated as not published, retried after the short TTL.
    }
    epochFiles.set(epochId, { file }, { ttl: file ? FOUND_TTL_MS : MISSING_TTL_MS });
    return file;
}

export const getEpochs = () => ponderFetch<{ epochs: IndexedEpoch[] }>("/revshare/epochs");
export const getEpoch = (id: string) => ponderFetch<IndexedEpoch>(`/revshare/epochs/${id}`);
export const getClaims = (address: string) => ponderFetch<{ claims: IndexedClaim[] }>(`/revshare/claims/${address.toLowerCase()}`);
export const getRevshareStats = () => ponderFetch<Record<string, unknown>>("/revshare/stats");
export const getSourcesSince = (fromBlock: bigint) =>
    ponderFetch<{ fromBlock: string; sources: NonNullable<IndexedEpoch["sources"]> }>(`/revshare/sources?fromBlock=${fromBlock}`);

/**
 * What the pool holds for the next epoch, by where it came from: Pixel Market fees and royalties released since the
 * last posted range, the holders' half of royalties still in the splitter, and the rest (unclaimed payouts swept back,
 * a cancelled epoch's money, rounding dust). Market fees are summed before the bps floor, so they can run a few wei
 * over what arrived; the rest is clamped at zero for that.
 */
export function currentSplit(available: bigint, pending: bigint, since: { fromBlock: string; sources: NonNullable<IndexedEpoch["sources"]> }) {
    const marketWei = BigInt(since.sources.market.toPoolWei);
    const releasedWei = BigInt(since.sources.royalties.toPoolWei);
    const otherWei = available - marketWei - releasedWei - pending;
    return {
        fromBlock: since.fromBlock,
        marketFeesWei: marketWei.toString(),
        marketFills: since.sources.market.fills,
        royaltiesReleasedWei: releasedWei.toString(),
        royaltiesPendingWei: pending.toString(),
        royaltiesWei: (releasedWei + pending).toString(),
        otherWei: (otherWei > 0n ? otherWei : 0n).toString(),
    };
}

let statusCache: { at: number; value: Record<string, unknown> } | null = null;
let statusInFlight: Promise<Record<string, unknown>> | null = null;

/** The royalty splitter's ETH and WETH, and the holders' part of it (poolBps): royalties not yet released. */
async function splitterPending(weth: `0x${string}`) {
    const splitter = ROYALTY_SPLITTER_ADDRESS;
    if (!splitter) return null;
    const [eth, wrapped, poolBps] = await Promise.all([
        publicClient.getBalance({ address: splitter }),
        publicClient.readContract({ address: weth, abi: erc20Abi, functionName: "balanceOf", args: [splitter] }),
        publicClient.readContract({ address: splitter, abi: splitterAbi, functionName: "poolBps" }),
    ]);
    return { eth, wrapped, poolBps: Number(poolBps), toPool: ((eth + wrapped) * BigInt(poolBps)) / 10_000n };
}

/**
 * Pool balances straight from the chain (a claim depends on them), totals from the indexer, and where the money
 * comes from: market fees arrive in the pool on every fill; royalties wait in the splitter until release(), which
 * the epoch job calls before it builds, and WETH in the pool (a release() by anyone) until the job unwraps it.
 * `unallocatedWei` is the pool's own unallocated(), ETH only; `availableWei` is what the next epoch would split if it
 * were built now.
 */
async function readPoolStatus(): Promise<Record<string, unknown>> {
    const address = REVENUE_POOL_ADDRESS!;
    const [balance, outstanding, claimWindow, paused, nextEpochId, weth, cursor, stats, market] = await Promise.all([
        publicClient.getBalance({ address }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "outstanding" }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "claimWindow" }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "paused" }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "nextEpochId" }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "weth" }),
        publicClient.readContract({ address, abi: poolAbi, functionName: "cursorToBlock" }),
        getRevshareStats().catch(() => null),
        ponderFetch<{ feesToPoolWei?: string }>("/market/stats").catch(() => null),
    ]);
    // The next epoch starts right after the pool's cursor (a cancelled epoch moves it back); before the first one, at 0.
    const [poolWeth, pending, since] = await Promise.all([
        publicClient.readContract({ address: weth, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
        splitterPending(weth).catch(() => null),
        getSourcesSince(cursor > 0n ? cursor + 1n : 0n).catch(() => null),
    ]);
    const unallocated = balance - outstanding;
    const available = unallocated + poolWeth + (pending?.toPool ?? 0n);
    const royaltiesReleased = BigInt((stats as { royaltiesToPoolWei?: string } | null)?.royaltiesToPoolWei ?? "0");
    const value = {
        poolAddress: address,
        splitterAddress: ROYALTY_SPLITTER_ADDRESS ?? null,
        balanceWei: balance.toString(),
        outstandingWei: outstanding.toString(),
        unallocatedWei: unallocated.toString(),
        availableWei: available.toString(),
        sources: {
            // All time, paid straight into the pool on every market fill.
            marketFeesWei: market?.feesToPoolWei ?? null,
            // All time: released into the pool, plus the holders' part still waiting in the splitter.
            royaltiesReleasedWei: royaltiesReleased.toString(),
            royaltiesPendingWei: pending ? pending.toPool.toString() : null,
        },
        // What availableWei is made of: the money that came in since the last posted epoch's range. Null when the
        // indexer is unreachable (or predates /revshare/sources).
        current: since ? currentSplit(available, pending?.toPool ?? 0n, since) : null,
        splitter: pending
            ? { ethWei: pending.eth.toString(), wethWei: pending.wrapped.toString(), poolBps: pending.poolBps }
            : null,
        // Default for future posts only; use each epoch's sweepableAt for existing payouts.
        claimWindowSeconds: Number(claimWindow),
        paused,
        nextEpochId: nextEpochId.toString(),
        totals: stats,
    };
    statusCache = { at: Date.now(), value };
    return value;
}

/** The pool's status, cached for a few seconds; concurrent callers share one read. */
export async function getPoolStatus(): Promise<Record<string, unknown>> {
    if (statusCache && Date.now() - statusCache.at < MARKET_CACHE_TTL_MS) return statusCache.value;
    statusInFlight ??= readPoolStatus().finally(() => {
        statusInFlight = null;
    });
    return statusInFlight;
}
