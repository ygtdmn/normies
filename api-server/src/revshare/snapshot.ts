import { ContractFunctionExecutionError, ContractFunctionRevertedError, type PublicClient, parseAbi } from "viem";
import { REVSHARE_CONFIG, type RevshareConfig } from "./config.js";
import type { WalletState } from "./score.js";

/**
 * The state the score reads, taken straight from an RPC node at one block: who holds which Normie, what is attached
 * to each, every wallet's balance, what sellers have escrowed in active listings and (config version 5 on) what each
 * Normie holds in the Arena. Nothing comes from our indexer, so anyone with an archive node gets the same answer.
 */
export interface SnapshotAddresses {
    normies: `0x${string}`;
    /** NormiesCanvasStorageV2: pixel balances live there next to the overlays. */
    pixelStorage: `0x${string}`;
    market: `0x${string}`;
}

export const TOTAL_TOKEN_IDS = 10_000;

const normiesAbi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)"]);
const pixelStorageAbi = parseAbi([
    "function attachedOf(uint256 tokenId) view returns (uint256)",
    "function balanceOf(address account) view returns (uint256)",
]);
const marketAbi = parseAbi([
    "struct Listing { address seller; uint64 expiry; bool partialFill; uint8 status; uint96 pricePerPixel; uint32 amount; uint32 remaining; }",
    "function nextListingId() view returns (uint256)",
    "function getListing(uint256 listingId) view returns (Listing)",
]);
const STATUS_ACTIVE = 1;
/** NormiesArenaStorage v3: a Normie's balance now, net of every started round's price it paid. */
const arenaAbi = parseAbi(["function balanceOf(uint256 id) view returns (uint256)"]);

/** Calls per eth_call, and how many eth_calls are in flight at once. Small enough for a public archive node. */
const CALLS_PER_CHUNK = 400;
const CONCURRENCY = 3;

/**
 * viem's own batching fires every batch at once, which times out slow nodes (a fork, a rate limited archive RPC).
 * This sends fixed chunks with a small, steady concurrency and keeps results in call order.
 */
async function chunkedMulticall<T>(
    client: PublicClient,
    contracts: readonly unknown[],
    options: { blockNumber: bigint; allowFailure: boolean },
): Promise<T[]> {
    const chunks: unknown[][] = [];
    for (let i = 0; i < contracts.length; i += CALLS_PER_CHUNK) chunks.push(contracts.slice(i, i + CALLS_PER_CHUNK));
    const results: T[][] = new Array(chunks.length);
    let next = 0;
    const worker = async () => {
        while (next < chunks.length) {
            const at = next;
            next += 1;
            results[at] = (await client.multicall({
                blockNumber: options.blockNumber,
                allowFailure: options.allowFailure,
                batchSize: 0, // one eth_call per chunk
                contracts: chunks[at] as never,
            })) as T[];
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, chunks.length) }, worker));
    return results.flat();
}

/**
 * True when ownerOf itself reverted. viem reports a request the node refused (a timeout, a rate limit, a block it has
 * no state for) as a failure of every call in the chunk, and that says nothing about who owns those Normies.
 */
function ownerOfReverted(error: unknown): boolean {
    return (
        error instanceof ContractFunctionExecutionError &&
        error.functionName === "ownerOf" &&
        error.cause instanceof ContractFunctionRevertedError
    );
}

export async function readState(
    client: PublicClient,
    addresses: SnapshotAddresses,
    blockNumber: bigint,
    config: RevshareConfig = REVSHARE_CONFIG,
): Promise<WalletState[]> {
    const ids = Array.from({ length: TOTAL_TOKEN_IDS }, (_, i) => BigInt(i));

    // Burned ids revert on ownerOf, so failures are expected and simply mean "no such Normie at this block".
    const owners = await chunkedMulticall<{ status: "success" | "failure"; result?: unknown; error?: unknown }>(
        client,
        ids.map((id) => ({ address: addresses.normies, abi: normiesAbi, functionName: "ownerOf", args: [id] })),
        { blockNumber, allowFailure: true },
    );
    const live: { tokenId: number; owner: string }[] = [];
    owners.forEach((r, i) => {
        if (r.status === "success") live.push({ tokenId: i, owner: (r.result as string).toLowerCase() });
        else if (!ownerOfReverted(r.error)) throw r.error;
    });
    if (live.length === 0) throw new Error(`no Normie has an owner at block ${blockNumber}: this node does not have that block's state`);

    const attached = await chunkedMulticall<bigint>(
        client,
        live.map(({ tokenId }) => ({ address: addresses.pixelStorage, abi: pixelStorageAbi, functionName: "attachedOf", args: [BigInt(tokenId)] })),
        { blockNumber, allowFailure: false },
    );

    const wallets = new Map<string, WalletState>();
    const wallet = (address: string) => {
        let w = wallets.get(address);
        if (!w) {
            w = { address, tokens: 0, pixels: 0n };
            wallets.set(address, w);
        }
        return w;
    };
    live.forEach(({ owner }, i) => {
        const w = wallet(owner);
        w.tokens += 1;
        w.pixels += attached[i];
    });

    // Arena deposits follow the Normie: its holder is the only one paid on withdraw, so the balance is theirs until a
    // started round charges it into the pool. Burned Normies are not in `live` (their balance waits for rescue).
    const arena = config.arenaStorage as `0x${string}` | undefined;
    if (arena && (await client.getCode({ address: arena, blockNumber }))) {
        const deposits = await chunkedMulticall<bigint>(
            client,
            live.map(({ tokenId }) => ({ address: arena, abi: arenaAbi, functionName: "balanceOf", args: [BigInt(tokenId)] })),
            { blockNumber, allowFailure: false },
        );
        live.forEach(({ owner }, i) => {
            if (deposits[i] > 0n) wallet(owner).pixels += deposits[i];
        });
    }

    // Wallet balances of every Normie holder. A wallet without a Normie scores zero, so nobody else is read.
    const holders = [...wallets.keys()];
    const balances = await chunkedMulticall<bigint>(
        client,
        holders.map((account) => ({ address: addresses.pixelStorage, abi: pixelStorageAbi, functionName: "balanceOf", args: [account] })),
        { blockNumber, allowFailure: false },
    );
    holders.forEach((account, i) => {
        const balance = balances[i];
        if (balance > 0n) wallet(account).pixels += balance;
    });

    // Pixels escrowed in an active listing still belong to the seller. The market's own balance is excluded later.
    const nextListingId = await client.readContract({
        address: addresses.market,
        abi: marketAbi,
        functionName: "nextListingId",
        blockNumber,
    });
    if (nextListingId > 1n) {
        const listingIds = Array.from({ length: Number(nextListingId - 1n) }, (_, i) => BigInt(i + 1));
        const listings = await chunkedMulticall<{ seller: string; status: number; remaining: number }>(
            client,
            listingIds.map((id) => ({ address: addresses.market, abi: marketAbi, functionName: "getListing", args: [id] })),
            { blockNumber, allowFailure: false },
        );
        for (const l of listings) {
            if (l.status === STATUS_ACTIVE && l.remaining > 0) wallet(l.seller.toLowerCase()).pixels += BigInt(l.remaining);
        }
    }

    return [...wallets.values()].sort((a, b) => (a.address < b.address ? -1 : 1));
}
