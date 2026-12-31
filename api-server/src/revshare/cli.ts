import "dotenv/config";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPublicClient, createWalletClient, http, parseAbi, parseAbiItem, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry, mainnet, sepolia } from "viem/chains";
import { buildEpoch, type EpochAddresses, type EpochFile } from "./build.js";
import { configHash, isRulesHash, rulesDifferences } from "./config.js";
import { epochFilePath, lockRevshareDir, publishEpochFile, REVSHARE_DIR, writeWorkFile } from "./files.js";
import { safeBatch } from "./proposal.js";
import { confirmPublished, epochUrl } from "./publish.js";
import {
    endAtOrAfter,
    epochEndBlock,
    epochMismatches,
    fileProblems,
    postedMismatches,
    prePostProblems,
    requireIndependentVerifier,
    type PoolState,
    type UnopenedEpoch,
} from "./guards.js";

/**
 * Revenue share epochs from the command line.
 *
 *   pnpm revshare build --epoch <id> --from <block> --to <block> [--amount <wei>]
 *   pnpm revshare verify <epoch.json> [--config-from-file]
 *   pnpm revshare run [--dry-run]
 *
 * A posted root opens for claims POST_DELAY (24 hours) later and pays out for good from then on; only a guardian can
 * cancel it before that. So posting follows one fixed order and stops at the first thing that is not right: release the splitter, unwrap the pool, wait until those transfers
 * are finalized, build, rebuild on a second independent RPC and compare everything, re-read the pool, post, and
 * read the posted epoch back. The rules live in guards.ts.
 *
 * `run` is that whole sequence, for the server's monthly systemd timer (ygtdmn/normies-infra). It refuses to post an epoch shorter
 * than MIN_EPOCH_BLOCKS or while the previous epoch has not opened for claims, so a double run is harmless, and it
 * never posts without RPC_URL_VERIFY. A run that leaves a person something to do (a Safe proposal written or still
 * waiting) exits with code 2, so the timer unit shows as failed and alerts.
 *
 * No owner key on the server: the job's PRIVATE_KEY holds the pool's POSTER role and nothing else.
 * It posts directly; claims open POST_DELAY (24 h) later, and until then the Operations Safe can cancel a bad
 * epoch with cancelEpoch. A key without the role (or the owner, on a local fork, which may post too) falls back to
 * writing <REVSHARE_DIR>/proposals/<id>.safe.json, a Safe Transaction Builder batch for the pool owner, and stops;
 * until the pool shows that epoch posted, later runs leave the proposal and its epoch file alone.
 *
 * Approval mode (REVSHARE_REQUIRE_APPROVAL=true): `run` stops right before postEpoch, leaves REVSHARE_DIR/pending/<id>.json
 * and exits 2 so Discord is paged; `pending` reminds (daily timer), `approve <id>` posts after the same last-moment
 * checks, `reject <id>` drops it. On the server: sudo normies revshare <command>.
 *
 * `build` and `verify` are the manual path. `build` needs the epoch id explicitly (the pool's next id can move
 * while a build runs) and writes <REVSHARE_DIR>/epochs/<id>.json. `verify` rebuilds a file from chain state,
 * amount included, and then checks it against the pool: a posted epoch must match what the pool recorded, an
 * unposted one must be postable right now. The file has to use the rules in config.ts (or, for an epoch posted under
 * earlier ones, those); --config-from-file rebuilds it under whatever rules it carries. Run it on an RPC other than
 * the one that built the file, before anyone sends the postEpoch call.
 */
/**
 * Env: RPC_URL (an archive node), CHAIN_ID (1, 11155111 or 31337), NORMIES_ADDRESS (mainnet Normies by default),
 * CANVAS_STORAGE_V2_ADDRESS, MARKET_ADDRESS, CANVAS_V2_ADDRESS, REVENUE_POOL_ADDRESS, optional ROYALTY_SPLITTER_ADDRESS
 * and REVSHARE_DIR (data/revshare by default). `run` also needs PRIVATE_KEY (a key holding the pool's POSTER role, or
 * any key, which then writes a Safe proposal instead; or FROM, an unlocked account on anvil) and takes RPC_URL_VERIFY, EPOCH_FINALITY_BLOCKS (64), MIN_EPOCH_BLOCKS (7000, about 23 hours),
 * REVSHARE_GENESIS_BLOCK (the first epoch's start; PIXEL_MARKET_START_BLOCK is also accepted) and
 * REVSHARE_PUBLIC_URL (https://indexer.normies.art/revshare-epochs; <base>/<id>.json becomes the on-chain dataURI). The
 * server serves REVSHARE_DIR/epochs at that URL, and a real run reads the file back through it before it posts (see
 * publish.ts).
 */
const RPC_URL = process.env.RPC_URL;
const CHAIN_ID = Number(process.env.CHAIN_ID ?? 1);

// A local Anvil mainnet fork carries mainnet's Multicall3, but viem's foundry chain definition does not list it.
const anvilFork = {
    ...foundry,
    contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" as const } },
};

// A snapshot is tens of thousands of historical reads, so the client is patient.
const chain = CHAIN_ID === 1 ? mainnet : CHAIN_ID === 31_337 ? anvilFork : sepolia;
const publicClient = createPublicClient({
    chain,
    transport: http(RPC_URL, { timeout: 600_000, retryCount: 3, retryDelay: 2_000 }),
}) as PublicClient;

function env(name: string): `0x${string}` {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is not set`);
    return value as `0x${string}`;
}

function addresses(): EpochAddresses {
    if (!RPC_URL) throw new Error("RPC_URL is not set");
    return {
        normies: (process.env.NORMIES_ADDRESS as `0x${string}` | undefined) ?? "0x9Eb6E2025B64f340691e424b7fe7022fFDE12438",
        pixelStorage: env("CANVAS_STORAGE_V2_ADDRESS"),
        market: env("MARKET_ADDRESS"),
        canvasV2: env("CANVAS_V2_ADDRESS"),
        pool: env("REVENUE_POOL_ADDRESS"),
        splitter: process.env.ROYALTY_SPLITTER_ADDRESS as `0x${string}` | undefined,
    };
}

function flag(args: string[], name: string): string | undefined {
    const at = args.indexOf(`--${name}`);
    return at === -1 ? undefined : args[at + 1];
}

const opsAbi = parseAbi([
    "function nextEpochId() view returns (uint256)",
    "function getEpoch(uint256) view returns ((bytes32 root, uint128 amount, uint128 claimed, uint64 claimableAt, uint64 sweepableAt, uint64 fromBlock, uint64 toBlock, uint8 status))",
    "function weth() view returns (address)",
    "function unwrap()",
    "function release()",
    "function postEpoch(bytes32 root, uint256 amount, uint64 fromBlock, uint64 toBlock, bytes32 configHash, string dataURI) returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function cursorToBlock() view returns (uint64)",
    "function unallocated() view returns (uint256)",
    "function paused() view returns (bool)",
    "function claimWindow() view returns (uint64)",
    "function outstanding() view returns (uint256)",
    "function owner() view returns (address)",
    "function hasAnyRole(address user, uint256 roles) view returns (bool)",
]);

/** NormiesAccess role bits. POSTER may call postEpoch and nothing else. */
const POSTER_ROLE = 1n << 2n;
const STATUS_CANCELLED = 3;

const proposalPath = (epochId: string | bigint) => join(REVSHARE_DIR, "proposals", `${epochId}.safe.json`);

/** Writes the Safe Transaction Builder batch for `epoch` next to the epoch files (not served by the API). */
function writeProposal(epoch: EpochFile, pool: `0x${string}`, safe: `0x${string}`, dataURI: string, chainId: number): string {
    mkdirSync(join(REVSHARE_DIR, "proposals"), { recursive: true });
    const path = proposalPath(epoch.epochId);
    writeFileSync(path, `${JSON.stringify(safeBatch(epoch, pool, safe, dataURI, chainId), null, 2)}\n`);
    return path;
}

function makeClient(url: string): PublicClient {
    return createPublicClient({ chain, transport: http(url, { timeout: 600_000, retryCount: 3, retryDelay: 2_000 }) }) as PublicClient;
}

async function poolState(client: PublicClient, pool: `0x${string}`): Promise<PoolState> {
    const [nextEpochId, cursorToBlock, unallocated, paused, claimWindow] = await Promise.all([
        client.readContract({ address: pool, abi: opsAbi, functionName: "nextEpochId" }),
        client.readContract({ address: pool, abi: opsAbi, functionName: "cursorToBlock" }),
        client.readContract({ address: pool, abi: opsAbi, functionName: "unallocated" }),
        client.readContract({ address: pool, abi: opsAbi, functionName: "paused" }),
        client.readContract({ address: pool, abi: opsAbi, functionName: "claimWindow" }),
    ]);
    const unopened = await unopenedEpoch(client, pool, nextEpochId);
    return { nextEpochId, cursorToBlock: BigInt(cursorToBlock), unallocated, paused, unopened, claimWindow: BigInt(claimWindow) };
}

/** The newest epoch that is not cancelled, if its claims have not opened by the latest block. */
async function unopenedEpoch(client: PublicClient, pool: `0x${string}`, nextEpochId: bigint): Promise<UnopenedEpoch | null> {
    const now = (await client.getBlock({ blockTag: "latest" })).timestamp;
    for (let id = nextEpochId - 1n; id >= 1n; id--) {
        const e = await client.readContract({ address: pool, abi: opsAbi, functionName: "getEpoch", args: [id] });
        if (e.status === STATUS_CANCELLED) continue;
        return BigInt(e.claimableAt) > now ? { id, claimableAt: BigInt(e.claimableAt) } : null;
    }
    return null;
}

/** The run stopped on something only a person can do; exit code 2 makes the systemd unit fail and alert. */
function needsAction(message: string): void {
    console.error(`ACTION NEEDED: ${message}`);
    process.exitCode = 2;
}

/** The chain's finalized block, or null when the provider does not serve the tag (a local fork). */
async function finalizedBlock(client: PublicClient): Promise<bigint | null> {
    try {
        return (await client.getBlock({ blockTag: "finalized" })).number;
    } catch {
        return null;
    }
}

/** Both providers must be on the same chain and agree on the epoch's last block, or a rebuild proves nothing. */
async function sameChainAt(first: PublicClient, second: PublicClient, block: bigint) {
    const [idA, idB, a, b] = await Promise.all([
        first.getChainId(),
        second.getChainId(),
        first.getBlock({ blockNumber: block }),
        second.getBlock({ blockNumber: block }),
    ]);
    if (idA !== idB) throw new Error(`the two RPCs are on different chains (${idA} vs ${idB})`);
    if (a.hash !== b.hash) throw new Error(`the two RPCs disagree on block ${block}: ${a.hash} vs ${b.hash}`);
}

function fail(problems: string[], what: string): void {
    if (problems.length === 0) return;
    throw new Error(`${what}:\n  - ${problems.join("\n  - ")}`);
}

const epochPostedEvent = parseAbiItem(
    "event EpochPosted(uint256 indexed epochId, bytes32 root, uint256 amount, uint64 fromBlock, uint64 toBlock, uint64 claimableAt, uint64 sweepableAt, bytes32 configHash, string dataURI)",
);

/**
 * What an epoch's EpochPosted event says about its rules and file; the pool does not store either. The block comes
 * from a search over the pool's next id, because many nodes answer eth_getLogs for a few blocks only.
 */
async function postedEvent(pool: `0x${string}`, file: EpochFile) {
    const id = BigInt(file.epochId);
    let first = BigInt(file.toBlock) + 1n;
    let last = await publicClient.getBlockNumber();
    while (first < last) {
        const blockNumber = (first + last) / 2n;
        const next = await publicClient.readContract({ address: pool, abi: opsAbi, functionName: "nextEpochId", blockNumber });
        if (next > id) last = blockNumber;
        else first = blockNumber + 1n;
    }
    const [log] = await publicClient.getLogs({ address: pool, event: epochPostedEvent, args: { epochId: id }, fromBlock: first, toBlock: first });
    if (!log) throw new Error(`no EpochPosted event for epoch ${id} in block ${first}`);
    return log.args;
}

// ──────────────────────────────────────────────
//  Approval mode
// ──────────────────────────────────────────────

/**
 * With REVSHARE_REQUIRE_APPROVAL=true a run builds, verifies on the second RPC and publishes the epoch file, then
 * stops before postEpoch and leaves a marker in REVSHARE_DIR/pending. It exits 2 ("action needed"), which pages
 * Discord; later runs and the daily reminder keep paging until someone posts it with `approve <id>` (which re-checks
 * the pool first) or drops it with `reject <id>`.
 */
interface PendingApproval {
    epochId: string;
    root: `0x${string}`;
    total: string;
    amount: string;
    payouts: number;
    fromBlock: string;
    toBlock: string;
    dataURI: string;
    builtAt: string;
}

const approvalRequired = () => /^(1|true|yes)$/i.test(process.env.REVSHARE_REQUIRE_APPROVAL ?? "");
const pendingPath = (epochId: string | bigint) => join(REVSHARE_DIR, "pending", `${epochId}.json`);
const ADMIN = "sudo normies revshare";

function writePending(epoch: EpochFile, dataURI: string): PendingApproval {
    const pending: PendingApproval = {
        epochId: epoch.epochId,
        root: epoch.root,
        total: epoch.total,
        amount: epoch.amount,
        payouts: epoch.leaves.length,
        fromBlock: epoch.fromBlock,
        toBlock: epoch.toBlock,
        dataURI,
        builtAt: new Date().toISOString(),
    };
    mkdirSync(join(REVSHARE_DIR, "pending"), { recursive: true });
    writeFileSync(pendingPath(epoch.epochId), `${JSON.stringify(pending, null, 2)}\n`);
    return pending;
}

function remindPending(p: PendingApproval): void {
    const eth = (wei: string) => (Number(BigInt(wei) / 10n ** 12n) / 1e6).toFixed(6);
    needsAction(`revenue share epoch ${p.epochId} is built, verified and waiting for your approval`);
    console.log(`  blocks ${p.fromBlock}..${p.toBlock}, ${p.payouts} payouts, ${eth(p.total)} ETH (${p.total} wei)`);
    console.log(`  root ${p.root}`);
    console.log(`  file ${p.dataURI}`);
    console.log(`  built ${p.builtAt}`);
    console.log(`  post it:   ${ADMIN} approve ${p.epochId}`);
    console.log(`  drop it:   ${ADMIN} reject ${p.epochId}`);
}

function poster() {
    if (!process.env.PRIVATE_KEY && !process.env.FROM) throw new Error("PRIVATE_KEY (or FROM on anvil) is not set");
    const account = process.env.PRIVATE_KEY ? privateKeyToAccount(process.env.PRIVATE_KEY as Hex) : (process.env.FROM as `0x${string}`);
    return { account, wallet: createWalletClient({ account, chain, transport: http(RPC_URL, { timeout: 120_000 }) }) };
}

/** Posts an approved epoch: the same last-moment pool checks and public-file check as a run, then postEpoch. */
async function approveEpoch(epochId: string): Promise<void> {
    if (!/^\d+$/.test(epochId)) throw new Error("approve needs an epoch id");
    if (!existsSync(pendingPath(epochId))) throw new Error(`no epoch ${epochId} is waiting for approval`);
    const pending = JSON.parse(readFileSync(pendingPath(epochId), "utf8")) as PendingApproval;
    const epoch = JSON.parse(readFileSync(epochFilePath(epochId), "utf8")) as EpochFile;
    if (epoch.root !== pending.root || epoch.total !== pending.total || fileProblems(epoch).length > 0) {
        throw new Error(`the epoch file changed since it was built (root ${epoch.root}); reject it and let the job rebuild`);
    }
    const a = addresses();
    fail(prePostProblems(epoch, await poolState(publicClient, a.pool)), `epoch ${epochId} cannot be posted`);
    const dataURI = await confirmPublished(epoch);
    const { account, wallet } = poster();
    await postEpochOnChain(epoch, dataURI, account, wallet);
    rmSync(pendingPath(epochId), { force: true });
}

/** Drops a waiting epoch; the next run builds the same range again (and asks again). */
async function rejectEpoch(epochId: string): Promise<void> {
    if (!/^\d+$/.test(epochId)) throw new Error("reject needs an epoch id");
    if (!existsSync(pendingPath(epochId))) throw new Error(`no epoch ${epochId} is waiting for approval`);
    // An approve can post and still fail afterwards. From then on holders claim with this file, so it stays.
    const nextEpochId = await publicClient.readContract({ address: addresses().pool, abi: opsAbi, functionName: "nextEpochId" });
    if (BigInt(epochId) < nextEpochId) {
        rmSync(pendingPath(epochId), { force: true });
        console.log(`epoch ${epochId} is already posted, so its file stays; if it is wrong, the Operations Safe can cancelEpoch(${epochId}) until its claims open`);
        return;
    }
    rmSync(pendingPath(epochId), { force: true });
    rmSync(epochFilePath(epochId), { force: true });
    console.log(`epoch ${epochId} rejected: its file is withdrawn and the next run builds the range again`);
}

/** The daily reminder: pages while an epoch waits, and clears markers of epochs that have since been posted. */
async function remindIfPending(): Promise<void> {
    const dir = join(REVSHARE_DIR, "pending");
    if (!existsSync(dir)) return console.log("nothing is waiting for approval");
    const nextEpochId = await publicClient.readContract({ address: addresses().pool, abi: opsAbi, functionName: "nextEpochId" });
    let waiting = 0;
    for (const name of readdirSync(dir).filter((n) => /^\d+\.json$/.test(n))) {
        const id = BigInt(name.replace(".json", ""));
        if (id < nextEpochId) {
            rmSync(join(dir, name), { force: true }); // posted since
            continue;
        }
        remindPending(JSON.parse(readFileSync(join(dir, name), "utf8")) as PendingApproval);
        waiting++;
    }
    if (waiting === 0) console.log("nothing is waiting for approval");
}

/** The monthly job. Every step is idempotent and the run stops at the first thing that is not right. */
async function runEpoch(dryRun: boolean, replaceProposal: boolean) {
    const a = addresses();
    const finality = BigInt(process.env.EPOCH_FINALITY_BLOCKS ?? 64);
    const minBlocks = BigInt(process.env.MIN_EPOCH_BLOCKS ?? 7000);
    const account = process.env.PRIVATE_KEY
        ? privateKeyToAccount(process.env.PRIVATE_KEY as Hex)
        : (process.env.FROM as `0x${string}` | undefined);
    if (!account && !dryRun) throw new Error("PRIVATE_KEY (or FROM on anvil) is not set");
    // Checked before anything is sent, so a misconfigured job does not even release or unwrap.
    const verifierUrl = dryRun && !process.env.RPC_URL_VERIFY ? null : requireIndependentVerifier(RPC_URL, process.env.RPC_URL_VERIFY);
    if (!verifierUrl) console.log("dry run without RPC_URL_VERIFY: the second-RPC rebuild is skipped; a real run refuses");
    const wallet = account ? createWalletClient({ account, chain, transport: http(RPC_URL, { timeout: 120_000 }) }) : null;

    // 1. Where the last epoch ended.
    const nextEpochId = await publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "nextEpochId" });
    // An epoch proposed to the Safe and not yet posted: its file is what the signers are checking, so leave it be.
    if (existsSync(proposalPath(nextEpochId)) && !replaceProposal) {
        needsAction(`epoch ${nextEpochId} is still waiting for the pool owner to execute ${proposalPath(nextEpochId)}`);
        console.log("(rerun with --replace-proposal to rebuild it, then delete the old transaction from the Safe queue)");
        return;
    }
    // Approval mode: an epoch already built and waiting is not rebuilt, only reminded about.
    if (existsSync(pendingPath(nextEpochId))) {
        remindPending(JSON.parse(readFileSync(pendingPath(nextEpochId), "utf8")) as PendingApproval);
        return;
    }
    // One unopened epoch at a time (see prePostProblems). Checked here too, so an early run stops before building.
    const unopened = await unopenedEpoch(publicClient, a.pool, nextEpochId);
    if (unopened) {
        console.log(
            `epoch ${unopened.id} opens for claims at ${new Date(Number(unopened.claimableAt) * 1000).toISOString()}; ` +
                "nothing to post until then",
        );
        return;
    }
    // The pool's cursor, not the last epoch's range: a cancelled epoch hands its range back to be posted again.
    const cursor = BigInt(await publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "cursorToBlock" }));
    let fromBlock: bigint;
    if (cursor > 0n) {
        fromBlock = cursor + 1n;
    } else {
        const genesis = process.env.REVSHARE_GENESIS_BLOCK ?? process.env.PIXEL_MARKET_START_BLOCK;
        if (!genesis) throw new Error("first epoch: set REVSHARE_GENESIS_BLOCK");
        fromBlock = BigInt(genesis);
    }

    // 2. Sweep royalties and WETH into the pool so the epoch holds everything earned so far. Both are
    //    permissionless; skipped when there is nothing to move.
    let settledAt = 0n;
    if (wallet && !dryRun) {
        const weth = await publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "weth" });
        if (a.splitter) {
            const [eth, wrapped] = await Promise.all([
                publicClient.getBalance({ address: a.splitter }),
                publicClient.readContract({ address: weth, abi: opsAbi, functionName: "balanceOf", args: [a.splitter] }),
            ]);
            if (eth + wrapped > 0n) {
                const hash = await wallet.writeContract({ address: a.splitter, abi: opsAbi, functionName: "release" });
                const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 600_000 });
                if (r.status !== "success") throw new Error(`release() reverted: ${hash}`);
                settledAt = r.blockNumber;
                console.log(`splitter released ${eth + wrapped} wei in block ${r.blockNumber}`);
            }
        }
        const poolWeth = await publicClient.readContract({ address: weth, abi: opsAbi, functionName: "balanceOf", args: [a.pool] });
        if (poolWeth > 0n) {
            const hash = await wallet.writeContract({ address: a.pool, abi: opsAbi, functionName: "unwrap" });
            const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 600_000 });
            if (r.status !== "success") throw new Error(`unwrap() reverted: ${hash}`);
            settledAt = r.blockNumber;
            console.log(`pool unwrapped ${poolWeth} wei of WETH in block ${r.blockNumber}`);
        }
        // Anyone can release, and a guardian can cancel, minutes before this run. Both were read at the latest block
        // above, so the epoch has to reach it too, or that money would only count for the next one. (A local chain
        // stands still when nothing is sent to it.)
        const head = await publicClient.getBlockNumber({ cacheTime: 0 });
        if (CHAIN_ID !== 31_337 && head > settledAt) settledAt = head;
        if (settledAt > 0n) console.log(`waiting until block ${settledAt} is final (about 15 minutes)`);
    }

    // 3. The epoch ends at a finalized block (and at least EPOCH_FINALITY_BLOCKS deep) that already includes all
    //    that, so neither a reorg nor a late transfer can change what it covers.
    const toBlock = await endAtOrAfter(
        settledAt,
        async () => epochEndBlock(await publicClient.getBlockNumber(), await finalizedBlock(publicClient), finality),
        () => new Promise((r) => setTimeout(r, 15_000)),
    );
    if (settledAt > 0n) console.log(`block ${settledAt} is final; epoch ends at ${toBlock}`);
    if (toBlock < fromBlock + minBlocks - 1n) {
        console.log(`epoch ${nextEpochId} would cover only ${toBlock - fromBlock + 1n} blocks (from ${fromBlock} to ${toBlock}); nothing to post yet`);
        return;
    }

    // 4. Build, save, verify. A pool with nothing unreserved has nothing to distribute; that is not an error.
    const [poolBalance, outstanding] = await Promise.all([
        publicClient.getBalance({ address: a.pool, blockNumber: toBlock }),
        publicClient.readContract({ address: a.pool, abi: parseAbi(["function outstanding() view returns (uint256)"]), functionName: "outstanding", blockNumber: toBlock }),
    ]);
    if (poolBalance <= outstanding) {
        console.log(`epoch ${nextEpochId}: the pool holds nothing unreserved at block ${toBlock}; nothing to post`);
        return;
    }
    const epoch = await buildEpoch(publicClient, a, { fromBlock, toBlock, epochId: nextEpochId });
    if (BigInt(epoch.total) === 0n) {
        console.log(`epoch ${epoch.epochId}: ${epoch.amount} wei is too little to pay out; not posting`);
        return;
    }
    const path = writeWorkFile(epoch, dryRun);
    console.log(`epoch ${epoch.epochId}: blocks ${fromBlock}..${toBlock}, ${epoch.leaves.length} payouts, ${epoch.total} wei of ${epoch.amount} -> ${path}`);
    // 5. Rebuild from scratch on the second provider: its own amount, its own samples, its own scores.
    if (verifierUrl) {
        const second = makeClient(verifierUrl);
        await sameChainAt(publicClient, second, toBlock);
        const again = await buildEpoch(second, a, { fromBlock, toBlock, epochId: nextEpochId, config: epoch.config });
        fail(epochMismatches(epoch, again), "the second RPC built a different epoch; not posting");
        console.log(`verified against the second RPC: ${epoch.root}`);
    }

    // 6. Building took a while: read the pool again and post only if this epoch still fits it exactly.
    fail(prePostProblems(epoch, await poolState(publicClient, a.pool)), `epoch ${epoch.epochId} cannot be posted`);
    if (dryRun || !wallet) {
        console.log(`dry run: would post root ${epoch.root} for ${epoch.total} wei`);
        return;
    }

    // 7. The payout table must be public before its root is: the file is served from this server's REVSHARE_DIR. The
    //    pool still counts this id as its next one, so no posted epoch's file can be the one it replaces.
    publishEpochFile(epoch);
    const dataURI = await confirmPublished(epoch);
    console.log(`epoch file is public: ${dataURI}`);
    if (approvalRequired()) {
        remindPending(writePending(epoch, dataURI));
        return;
    }
    await postEpochOnChain(epoch, dataURI, account!, wallet);
}

/**
 * Post with the POSTER role and read back what the pool recorded. Claims open POST_DELAY later; the guardian can
 * cancel until then. A key without the role hands the call to the pool owner instead.
 */
async function postEpochOnChain(
    epoch: EpochFile,
    dataURI: string,
    account: ReturnType<typeof privateKeyToAccount> | `0x${string}`,
    wallet: ReturnType<typeof createWalletClient>,
): Promise<void> {
    const a = addresses();
    const sender = typeof account === "string" ? account : account.address;
    const [poolOwner, canPost] = await Promise.all([
        publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "owner" }),
        publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "hasAnyRole", args: [sender, POSTER_ROLE] }),
    ]);
    if (!canPost && poolOwner.toLowerCase() !== sender.toLowerCase()) {
        const path = writeProposal(epoch, a.pool, poolOwner, dataURI, await publicClient.getChainId());
        needsAction(`${sender} lacks the POSTER role, so epoch ${epoch.epochId} was written as a Safe proposal: ${path}`);
        console.log(`import it into the Transaction Builder of ${poolOwner}; signers verify ${dataURI} on their own RPC before signing`);
        return;
    }
    const hash = await wallet.writeContract({
        account,
        chain,
        address: a.pool,
        abi: opsAbi,
        functionName: "postEpoch",
        args: [epoch.root, BigInt(epoch.total), BigInt(epoch.fromBlock), BigInt(epoch.toBlock), epoch.configHash, dataURI],
    });
    const r = await publicClient.waitForTransactionReceipt({ hash, timeout: 600_000 });
    if (r.status !== "success") throw new Error(`postEpoch reverted: ${hash}`);
    const posted = await publicClient.readContract({
        address: a.pool,
        abi: opsAbi,
        functionName: "getEpoch",
        args: [BigInt(epoch.epochId)],
        blockNumber: r.blockNumber,
    });
    fail(
        postedMismatches(epoch, { root: posted.root, amount: posted.amount, fromBlock: posted.fromBlock, toBlock: posted.toBlock }),
        `epoch ${epoch.epochId} was posted (${hash}) but the pool recorded something else; stop claims tooling and investigate`,
    );
    console.log(`epoch ${epoch.epochId} posted in block ${r.blockNumber} and read back: ${hash}`);
    console.log(
        `claims open at ${new Date(Number(posted.claimableAt) * 1000).toISOString()}; until then the Operations Safe ` +
            `can cancelEpoch(${epoch.epochId}) if anything is wrong. Everyone can check it with: pnpm revshare verify ${dataURI}`,
    );
}

async function main() {
    const [command, ...args] = process.argv.slice(2);

    // Everything that writes to REVSHARE_DIR, but for a dry run and the reminder.
    if (["build", "approve", "reject"].includes(command) || (command === "run" && !args.includes("--dry-run"))) await lockRevshareDir();

    if (command === "build") {
        const from = flag(args, "from");
        const to = flag(args, "to");
        const id = flag(args, "epoch");
        if (!from || !to) throw new Error("build needs --from and --to");
        // Read from the pool by default, the id could change before the post and orphan every leaf.
        if (!id) throw new Error("build needs --epoch <id>: the pool's next epoch id, as you intend to post it");
        const epoch = await buildEpoch(publicClient, addresses(), {
            fromBlock: BigInt(from),
            toBlock: BigInt(to),
            epochId: BigInt(id),
            amount: flag(args, "amount") ? BigInt(flag(args, "amount")!) : undefined,
        });
        if (BigInt(epoch.total) === 0n) {
            console.log(`epoch ${id}: ${epoch.amount} wei is too little to pay out; no file written`);
            return;
        }
        // Rebuilding a posted epoch's file is fine; replacing it with another epoch's is not.
        const pool = epoch.addresses.pool as `0x${string}`;
        if (BigInt(id) < (await publicClient.readContract({ address: pool, abi: opsAbi, functionName: "nextEpochId" }))) {
            const posted = await publicClient.readContract({ address: pool, abi: opsAbi, functionName: "getEpoch", args: [BigInt(id)] });
            if (posted.status !== STATUS_CANCELLED) fail(postedMismatches(epoch, posted), `epoch ${id} is already posted and this build is another epoch, so its file stays as it is`);
        }
        const path = publishEpochFile(epoch);
        const dataURI = epochUrl(epoch.epochId);
        console.log(`epoch ${epoch.epochId}: ${epoch.leaves.length} payouts, ${epoch.total} wei of ${epoch.amount} -> ${path}`);
        console.log(`samples: ${epoch.sampleBlocks.join(", ")}`);
        console.log(`next, on a second, independent RPC (it must print "verified" and "postable"):`);
        console.log(`  RPC_URL=<second rpc> pnpm revshare verify ${path}`);
        console.log(`then, and only then:`);
        console.log(
            `  cast send ${epoch.addresses.pool} "postEpoch(bytes32,uint256,uint64,uint64,bytes32,string)" ${epoch.root} ${epoch.total} ${epoch.fromBlock} ${epoch.toBlock} ${epoch.configHash} "${dataURI}"`,
        );
        return;
    }

    if (command === "verify") {
        const path = args[0];
        if (!path) throw new Error("verify needs a path or URL to an epoch file");
        // A posted epoch's dataURI works too: anyone can check the published file without a local copy.
        const file = (
            /^https?:\/\//.test(path) ? await (await fetch(path)).json() : JSON.parse(readFileSync(path, "utf8"))
        ) as EpochFile;
        // Checked first: under other rules a rebuild proves only that the file agrees with itself.
        if (!isRulesHash(configHash(file.config), BigInt(file.epochId))) {
            console.error(`DIFFERENT RULES epoch ${file.epochId} was not scored with the rules in config.ts:\n  - ${rulesDifferences(file.config).join("\n  - ")}`);
            if (!args.includes("--config-from-file")) {
                console.error("Is this checkout up to date? To rebuild the file under its own rules anyway: --config-from-file");
                process.exit(1);
            }
        }
        const a = addresses();
        const options = { fromBlock: BigInt(file.fromBlock), toBlock: BigInt(file.toBlock), epochId: BigInt(file.epochId), config: file.config };
        // The amount is recomputed from the pool at toBlock, unless the file was built with a deliberate --amount.
        const [balance, outstanding] = await Promise.all([
            publicClient.getBalance({ address: a.pool, blockNumber: options.toBlock }),
            publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "outstanding", blockNumber: options.toBlock }),
        ]);
        const chainAmount = (balance - outstanding).toString();
        const rebuilt = await buildEpoch(publicClient, a, chainAmount === file.amount ? options : { ...options, amount: BigInt(file.amount) });
        if (chainAmount !== file.amount) {
            console.warn(`note: the file distributes ${file.amount} wei; the pool held ${chainAmount} wei unreserved at block ${file.toBlock}`);
        }
        const problems = epochMismatches(file, rebuilt);
        if (problems.length > 0) {
            console.error(`MISMATCH epoch ${file.epochId}:\n  - ${problems.join("\n  - ")}`);
            process.exit(1);
        }
        console.log(`epoch ${file.epochId} verified: ${file.root}`);

        const pool = await poolState(publicClient, a.pool);
        if (BigInt(file.epochId) < pool.nextEpochId) {
            const posted = await publicClient.readContract({ address: a.pool, abi: opsAbi, functionName: "getEpoch", args: [BigInt(file.epochId)] });
            if (posted.status === STATUS_CANCELLED) {
                console.error(`CANCELLED epoch ${file.epochId}: it was withdrawn before its claims opened; its range is posted again under a new id`);
                process.exit(1);
            }
            const differs = postedMismatches(file, { root: posted.root, amount: posted.amount, fromBlock: posted.fromBlock, toBlock: posted.toBlock });
            const event = await postedEvent(a.pool, file);
            if (event.configHash !== file.configHash) differs.push(`configHash: file ${file.configHash}, pool ${event.configHash}`);
            if (differs.length > 0) {
                console.error(`POSTED DIFFERENTLY epoch ${file.epochId}:\n  - ${differs.join("\n  - ")}`);
                process.exit(1);
            }
            console.log(`epoch ${file.epochId} matches what the pool recorded; its file is ${event.dataURI}`);
            return;
        }
        const blockers = prePostProblems(file, pool);
        if (blockers.length > 0) {
            console.error(`NOT POSTABLE epoch ${file.epochId}:\n  - ${blockers.join("\n  - ")}`);
            process.exit(1);
        }
        console.log(`epoch ${file.epochId} is postable now`);
        return;
    }

    if (command === "approve") {
        await approveEpoch(args[0] ?? "");
        return;
    }

    if (command === "reject") {
        await rejectEpoch(args[0] ?? "");
        return;
    }

    if (command === "pending") {
        await remindIfPending();
        return;
    }

    if (command === "run") {
        await runEpoch(args.includes("--dry-run"), args.includes("--replace-proposal"));
        return;
    }

    console.error("usage: revshare build --epoch <id> --from <block> --to <block> [--amount <wei>] | verify <epoch.json> [--config-from-file] | run [--dry-run] [--replace-proposal] | pending | approve <id> | reject <id>");
    process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
