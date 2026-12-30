import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createSocket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    decodeFunctionData,
    encodeAbiParameters,
    encodeEventTopics,
    encodeFunctionResult,
    keccak256,
    multicall3Abi,
    numberToHex,
    parseAbi,
    parseTransaction,
    type Hex,
} from "viem";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { EpochFile } from "../src/revshare/build.js";

/**
 * The real command line against a small chain in memory: two holders, a pool with some ETH, one block every 12
 * seconds. The same server plays both RPC providers and the public file URL.
 */
const abi = parseAbi([
    "function ownerOf(uint256) view returns (address)",
    "function attachedOf(uint256) view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function nextListingId() view returns (uint256)",
    "function nextEpochId() view returns (uint256)",
    "function cursorToBlock() view returns (uint64)",
    "function unallocated() view returns (uint256)",
    "function outstanding() view returns (uint256)",
    "function paused() view returns (bool)",
    "function claimWindow() view returns (uint64)",
    "function weth() view returns (address)",
    "function owner() view returns (address)",
    "function hasAnyRole(address,uint256) view returns (bool)",
    "function getEpoch(uint256) view returns ((bytes32 root, uint128 amount, uint128 claimed, uint64 claimableAt, uint64 sweepableAt, uint64 fromBlock, uint64 toBlock, uint8 status))",
    "function postEpoch(bytes32 root, uint256 amount, uint64 fromBlock, uint64 toBlock, bytes32 configHash, string dataURI) returns (uint256)",
    "event EpochPosted(uint256 indexed epochId, bytes32 root, uint256 amount, uint64 fromBlock, uint64 toBlock, uint64 claimableAt, uint64 sweepableAt, bytes32 configHash, string dataURI)",
]);
const address = (n: number) => `0x${n.toString(16).padStart(40, "0")}` as Hex;
const [NORMIES, STORAGE, MARKET, CANVAS, POOL, WETH, ALICE, BOB] = [1, 2, 3, 4, 5, 6, 0xa1, 0xb1].map(address);
const GENESIS = 26_200_000n;
const OPENS_LATER = 86_400n;

type Post = { root: Hex; amount: bigint; fromBlock: bigint; toBlock: bigint; configHash: Hex; dataURI: string; block: bigint };
let chain: {
    head: bigint;
    finalized: bigint;
    poolWei: bigint;
    posts: Post[];
    /** The second provider has another idea of who holds #1. */
    secondDiffers: boolean;
};
let dir: string;
let server: Server;
let base: string;

const time = (block: bigint) => 1_790_000_000n + (block - GENESIS) * 12n;
const block = (number: bigint) => ({
    number: numberToHex(number), hash: keccak256(numberToHex(number)), timestamp: numberToHex(time(number)), parentHash: `0x${"0".repeat(64)}`,
    baseFeePerGas: "0x1", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [], extraData: "0x", logsBloom: "0x", difficulty: "0x0", size: "0x0", uncles: [],
});

function read(to: Hex, data: Hex, at: bigint, second: boolean): Hex {
    const { functionName, args = [] } = decodeFunctionData({ abi, data });
    const result = (value: unknown) => encodeFunctionResult({ abi, functionName, result: value } as never);
    const posts = chain.posts.filter((p) => p.block <= at);
    const reserved = posts.reduce((sum, p) => sum + p.amount, 0n);
    switch (functionName) {
        case "ownerOf": {
            const id = Number(args[0]);
            if (id === 3) throw new Error("burned");
            return result(id === 0 || (id === 1 && second && chain.secondDiffers) ? BOB : ALICE);
        }
        case "nextListingId": return result(1n);
        case "nextEpochId": return result(BigInt(posts.length + 1));
        case "cursorToBlock": return result(posts.at(-1)?.toBlock ?? 0n);
        case "outstanding": return result(reserved);
        case "unallocated": return result(chain.poolWei - reserved);
        case "paused": return result(false);
        case "claimWindow": return result(365n * 86_400n);
        case "weth": return result(WETH);
        case "owner": return result(address(9));
        case "hasAnyRole": return result(true);
        case "getEpoch": {
            const p = posts[Number(args[0]) - 1];
            return result({ ...p, claimed: 0n, claimableAt: time(p.block) + OPENS_LATER, sweepableAt: time(p.block) + 2n * OPENS_LATER, status: 1 });
        }
        default: return result(0n); // attachedOf, balanceOf
    }
}

/** Answers to the big per-Normie batches, which never change while this file runs. */
const batches = new Map<string, Hex>();

function answer(method: string, params: any[], second: boolean): unknown {
    const at = (tag: string) => (tag === "latest" || tag === undefined ? chain.head : tag === "finalized" ? chain.finalized : BigInt(tag));
    switch (method) {
        case "eth_chainId": return "0x1";
        case "eth_blockNumber": return numberToHex(chain.head);
        case "eth_getBlockByNumber": return block(at(params[0]));
        case "eth_getBalance": return numberToHex(params[0].toLowerCase() === POOL ? chain.poolWei : 0n);
        case "eth_getCode": return "0x"; // no Arena on this chain
        case "eth_call": {
            const { to, data } = params[0];
            if (to.toLowerCase() !== "0xca11bde05977b3631167028862be2a173976ca11") return read(to, data, at(params[1]), second);
            const key = `${second && chain.secondDiffers} ${data}`;
            if (batches.has(key)) return batches.get(key);
            const batch = decodeFunctionData({ abi: multicall3Abi, data });
            if (batch.functionName !== "aggregate3") throw new Error(batch.functionName);
            const result = batch.args[0].map(({ target, callData }) => {
                try {
                    return { success: true, returnData: read(target, callData, at(params[1]), second) };
                } catch {
                    return { success: false, returnData: "0xdf2d9b42" as Hex };
                }
            });
            const reply = encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result } as never);
            batches.set(key, reply);
            return reply;
        }
        case "eth_getTransactionCount": case "eth_maxPriorityFeePerGas": case "eth_gasPrice": return "0x1";
        case "eth_estimateGas": return "0x30d40";
        case "eth_sendRawTransaction": {
            const call = decodeFunctionData({ abi, data: parseTransaction(params[0]).data! });
            if (call.functionName !== "postEpoch") throw new Error(call.functionName);
            const [root, amount, fromBlock, toBlock, configHash, dataURI] = call.args;
            chain.head += 1n;
            chain.posts.push({ root, amount, fromBlock, toBlock, configHash, dataURI, block: chain.head });
            return keccak256(params[0]);
        }
        case "eth_getTransactionReceipt":
            return {
                transactionHash: params[0], blockNumber: numberToHex(chain.head), blockHash: block(chain.head).hash, status: "0x1", logs: [], transactionIndex: "0x0",
                gasUsed: "0x1", cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", from: ALICE, to: POOL, type: "0x2", contractAddress: null, logsBloom: "0x",
            };
        case "eth_getLogs":
            return chain.posts.flatMap((p, i) =>
                p.block < BigInt(params[0].fromBlock) || p.block > BigInt(params[0].toBlock) ? [] : [{
                    address: POOL, blockNumber: numberToHex(p.block), blockHash: block(p.block).hash, logIndex: "0x0", transactionIndex: "0x0", transactionHash: p.root, removed: false,
                    topics: encodeEventTopics({ abi, eventName: "EpochPosted", args: { epochId: BigInt(i + 1) } }),
                    data: encodeAbiParameters(
                        ["bytes32", "uint256", "uint64", "uint64", "uint64", "uint64", "bytes32", "string"].map((type) => ({ type })),
                        [p.root, p.amount, p.fromBlock, p.toBlock, 0n, 0n, p.configHash, p.dataURI],
                    ),
                }],
            );
        default: throw new Error(`the test chain does not know ${method}`);
    }
}

const epochPath = (id: number) => join(dir, "epochs", `${id}.json`);
const readEpoch = (id: number) => JSON.parse(readFileSync(epochPath(id), "utf8")) as EpochFile;

beforeAll(async () => {
    server = createServer(async (req, res) => {
        const file = /^\/files\/(\d+)\.json/.exec(req.url!);
        if (file) {
            const found = existsSync(epochPath(Number(file[1])));
            return void res.writeHead(found ? 200 : 404).end(found ? readFileSync(epochPath(Number(file[1]))) : "");
        }
        let body = "";
        for await (const part of req) body += part;
        const { id, method, params } = JSON.parse(body);
        let reply: object;
        try {
            reply = { result: answer(method, params, req.url === "/second") };
        } catch (err) {
            reply = { error: { code: -32601, message: (err as Error).message } };
        }
        res.setHeader("content-type", "application/json").end(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
    server.closeAllConnections();
    server.close();
});

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "revshare-"));
    // Short enough for a single sample: reading ten thousand owners is what takes the time here.
    chain = { head: GENESIS + 900n, finalized: GENESIS + 900n, poolWei: 10n ** 18n, posts: [], secondDiffers: false };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs one command. `until` ends it as soon as it prints that. */
async function revshare(args: string[], env: Record<string, string> = {}, until?: string): Promise<{ code: number | null; output: string }> {
    const child = spawn(process.execPath, ["--import", "tsx", "src/revshare/cli.ts", ...args], {
        cwd: join(import.meta.dirname, ".."),
        env: {
            PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", RPC_URL: `${base}/first`, RPC_URL_VERIFY: `${base}/second`, CHAIN_ID: "1",
            NORMIES_ADDRESS: NORMIES, CANVAS_STORAGE_V2_ADDRESS: STORAGE, MARKET_ADDRESS: MARKET, CANVAS_V2_ADDRESS: CANVAS, REVENUE_POOL_ADDRESS: POOL,
            REVSHARE_GENESIS_BLOCK: String(GENESIS), MIN_EPOCH_BLOCKS: "100", EPOCH_FINALITY_BLOCKS: "0", REVSHARE_DIR: dir, REVSHARE_PUBLIC_URL: `${base}/files`,
            // Anvil's first key: this chain only exists in this test.
            PRIVATE_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
            ...env,
        },
    });
    let output = "";
    const add = (chunk: Buffer) => {
        output += chunk;
        if (until && output.includes(until)) child.kill();
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    const code = await new Promise<number | null>((ok) => child.on("close", ok));
    return { code, output };
}

const SLOW = { timeout: 90_000 };

/** What a run in approval mode left behind, for the tests that start from there. */
let built: { file: EpochFile; pending: string };
const waiting = () => {
    for (const name of ["epochs", "pending"]) mkdirSync(join(dir, name));
    writeFileSync(epochPath(1), JSON.stringify(built.file));
    writeFileSync(join(dir, "pending", "1.json"), built.pending);
};
const post = (): Post => {
    const { root, total, fromBlock, toBlock, configHash } = built.file;
    return { root, amount: BigInt(total), fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock), configHash, dataURI: `${base}/files/1.json`, block: chain.head };
};

describe("revshare", SLOW, () => {
    it("run publishes the epoch it checked, approve posts it, and verify agrees with both", async () => {
        const run = await revshare(["run"], { REVSHARE_REQUIRE_APPROVAL: "true" });
        expect(run).toMatchObject({ code: 2, output: expect.stringContaining("waiting for your approval") });
        built = { file: readEpoch(1), pending: readFileSync(join(dir, "pending", "1.json"), "utf8") };
        expect(built.file.leaves.map((leaf) => leaf.account)).toEqual([ALICE, BOB]);
        expect(readdirSync(join(dir, "epochs"))).toEqual(["1.json"]);
        expect(readdirSync(join(dir, "work"))).toEqual([]);

        expect(await revshare(["approve", "1"])).toMatchObject({ code: 0, output: expect.stringContaining("epoch 1 posted in block") });
        expect(chain.posts).toEqual([post()]);

        const verified = `epoch 1 matches what the pool recorded; its file is ${base}/files/1.json`;
        expect(await revshare(["verify", `${base}/files/1.json`])).toMatchObject({ code: 0, output: expect.stringContaining(verified) });
        chain.posts[0].configHash = `0x${"1".repeat(64)}`;
        expect(await revshare(["verify", epochPath(1)])).toMatchObject({ code: 1, output: expect.stringContaining("configHash: file") });
    });

    it("run waits until everything it read at the latest block is final", async () => {
        chain.finalized = chain.head - 70n;
        const run = await revshare(["run"], {}, "is final (about 15 minutes)");
        expect(run.output).toContain(`waiting until block ${chain.head} is final`);
    });

    it("run leaves nothing public when the second RPC disagrees", async () => {
        chain.secondDiffers = true;
        expect(await revshare(["run"])).toMatchObject({ code: 1, output: expect.stringContaining("the second RPC built a different epoch") });
        expect(existsSync(epochPath(1))).toBe(false);
        expect(readdirSync(join(dir, "work"))).toEqual(["1.json"]);
    });

    it("run --dry-run publishes nothing and leaves a real run's file alone", async () => {
        mkdirSync(join(dir, "work"));
        writeFileSync(join(dir, "work", "1.json"), "a real run's build");
        const run = await revshare(["run", "--dry-run"], { RPC_URL_VERIFY: "" });
        expect(run).toMatchObject({ code: 0, output: expect.stringContaining("dry run: would post root") });
        expect(existsSync(epochPath(1))).toBe(false);
        expect(readFileSync(join(dir, "work", "1.json"), "utf8")).toBe("a real run's build");
        expect(chain.posts).toEqual([]);
    });

    it("run ends well when the pool holds too little to pay anyone", async () => {
        chain.poolWei = 1n;
        expect(await revshare(["run"])).toMatchObject({ code: 0, output: expect.stringContaining("1 wei is too little to pay out; not posting") });
        expect(existsSync(epochPath(1))).toBe(false);
    });

    it("build leaves a posted epoch's file as it is when the result is another epoch", async () => {
        waiting();
        chain.posts = [post()];
        const build = await revshare(["build", "--epoch", "1", "--from", built.file.fromBlock, "--to", String(BigInt(built.file.toBlock) - 200n)]);
        expect(build).toMatchObject({ code: 1, output: expect.stringContaining("epoch 1 is already posted and this build is another epoch") });
        expect(readEpoch(1)).toEqual(built.file);
    });

    it("verify stops at a file scored with other rules", async () => {
        const file = structuredClone(built.file);
        file.config.excluded.push(ALICE);
        writeFileSync(join(dir, "file.json"), JSON.stringify(file));
        const check = await revshare(["verify", join(dir, "file.json")]);
        expect(check.code).toBe(1);
        expect(check.output).toContain("DIFFERENT RULES epoch 1 was not scored with the rules in config.ts:\n  - excluded: file");
    });

    it("approve refuses a file whose leaves changed", async () => {
        waiting();
        const broken = structuredClone(built.file);
        broken.leaves[0].proof = [];
        writeFileSync(epochPath(1), JSON.stringify(broken));
        expect(await revshare(["approve", "1"])).toMatchObject({ code: 1, output: expect.stringContaining("the epoch file changed since it was built") });
        expect(chain.posts).toEqual([]);
    });

    it("reject withdraws a waiting epoch, but keeps the file of one that was posted after all", async () => {
        waiting();
        expect((await revshare(["reject", "../epochs/1"])).code).toBe(1);
        chain.posts = [post()];
        expect(await revshare(["reject", "1"])).toMatchObject({ code: 0, output: expect.stringContaining("epoch 1 is already posted, so its file stays") });
        expect(readdirSync(join(dir, "pending"))).toEqual([]);
        expect(readEpoch(1)).toEqual(built.file);

        writeFileSync(join(dir, "pending", "1.json"), built.pending);
        chain.posts = [];
        expect((await revshare(["reject", "1"])).code).toBe(0);
        expect(existsSync(epochPath(1))).toBe(false);
    });

    it.runIf(process.platform === "linux")("only one command changes the folder at a time", async () => {
        waiting();
        const other = createSocket().listen(`\0normies-revshare:${dir}`);
        expect(await revshare(["reject", "1"])).toMatchObject({ code: 1, output: expect.stringContaining("another revshare command is working") });
        expect(existsSync(epochPath(1))).toBe(true);
        await new Promise((ok) => other.close(ok));
        expect((await revshare(["reject", "1"])).code).toBe(0);
    });
});
