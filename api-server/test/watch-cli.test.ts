import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, numberToHex, pad, parseAbi, parseAbiItem, toHex, type AbiEvent, type Hex } from "viem";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The real watcher process, with this file playing both the chain and Discord. */
const POOL = "0x481384812e79bf0d11FC0b1704af445D5F06813c";
const ARENA = "0x235403069C8516369Eb36d29bb1a498a469Ab9f0";
const GIFTS = "0x0309407B7D56a99f32d4Ceb67e21bC1803b5aA8e";
const RPC_KEY = "k3y-that-nobody-else-should-see-1234";
const SOMEONE = getAddress(pad("0xabc", { size: 20 }));

const EVENTS = {
    posted: "event EpochPosted(uint256 indexed epochId, bytes32 root, uint256 amount, uint64 fromBlock, uint64 toBlock, uint64 claimableAt, uint64 sweepableAt, bytes32 configHash, string dataURI)",
    roles: "event RolesUpdated(address indexed user, uint256 indexed roles)",
    handover: "event OwnershipHandoverRequested(address indexed pendingOwner)",
    arenaSwept: "event Swept(address indexed to, uint256 amount)",
    poolSwept: "event Swept(uint256 indexed epochId, uint256 returnedToPool)",
    arenaWithdrawn: "event Withdrawn(uint256 indexed id, address indexed to, uint256 amount)",
    gifted: "event GiftedToNormie(address indexed from, uint256 indexed id, uint256 amount)",
} as const;

interface TestLog {
    address: string;
    topics: Hex[];
    data: Hex;
    blockNumber: Hex;
    transactionHash: Hex;
}
let logs: TestLog[];
let head: number;
let rpcDown: boolean;
/** The messages Discord does not take for now, and how often it was asked to. */
let refuses: (text: string) => boolean;
let refused: number;
let roles: bigint;
let sent: string[];
let dir: string;
let server: Server;
let base: string;
let watcher: ChildProcess | undefined;
let output: string;

const tx = (name: string) => keccak256(toHex(name));
function emit(at: number, name: string, address: string, event: keyof typeof EVENTS, args: Record<string, unknown>): void {
    const item = parseAbiItem(EVENTS[event] as string) as AbiEvent;
    const plain = item.inputs.filter((i) => !i.indexed);
    logs.push({
        address: address.toLowerCase(),
        topics: encodeEventTopics({ abi: [item], args } as never) as Hex[],
        data: encodeAbiParameters(plain, plain.map((i) => args[i.name!])),
        blockNumber: numberToHex(at),
        transactionHash: tx(name),
    });
}
const epochPosted = (at: number, name: string) =>
    emit(at, name, POOL, "posted", {
        epochId: 3n, root: tx("root"), amount: 1n, fromBlock: 1n, toBlock: 2n, claimableAt: 3n, sweepableAt: 4n, configHash: tx("config"), dataURI: "https://example.test/3.json",
    });

function answer(method: string, params: any[]): unknown {
    if (method === "eth_blockNumber") return numberToHex(head);
    if (method === "eth_getLogs") {
        const [{ address, topics, fromBlock, toBlock }] = params;
        return logs.filter(
            (l) => address.some((a: string) => a.toLowerCase() === l.address) && topics[0].includes(l.topics[0]) && BigInt(l.blockNumber) >= BigInt(fromBlock) && BigInt(l.blockNumber) <= BigInt(toBlock),
        );
    }
    if (method === "eth_call") {
        decodeFunctionData({ abi: parseAbi(["function rolesOf(address) view returns (uint256)"]), data: params[0].data });
        return pad(numberToHex(roles), { size: 32 });
    }
    throw new Error(`the test chain does not know ${method}`);
}

beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "watcher-"));
    [logs, sent, output, head, rpcDown, refuses, refused, roles] = [[], [], "", 100, false, () => false, 0, 0n];
    server = createServer(async (req, res) => {
        let body = "";
        for await (const part of req) body += part;
        const json = (status: number, value: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
        if (req.url === "/discord") {
            const { content } = JSON.parse(body);
            if (refuses(content)) return void (refused++, json(429, { retry_after: 0.01 }));
            sent.push(content);
            return void res.writeHead(204).end();
        }
        if (rpcDown) return void json(503, {});
        const { id, method, params } = JSON.parse(body);
        json(200, { jsonrpc: "2.0", id, result: answer(method, params) });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
    watcher?.kill();
    watcher = undefined;
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
    rmSync(dir, { recursive: true, force: true });
});

/** `speed` makes the process's clock run that many times faster. */
function start(env: Record<string, string> = {}, speed = 1): Promise<number | null> {
    const clock = `data:text/javascript,const now=Date.now,t=now();Date.now=()=>t+(now()-t)*${speed}`;
    watcher = spawn(process.execPath, ["--import", "tsx", "--import", clock, "src/watch/cli.ts"], {
        cwd: join(import.meta.dirname, ".."),
        env: {
            PATH: process.env.PATH, DOTENV_CONFIG_PATH: "/dev/null", RPC_URL: `${base}/v2/${RPC_KEY}`, DISCORD_WEBHOOK_URL: `${base}/discord`, DISCORD_MENTION: "<@1>",
            WATCHER_STATE: join(dir, "state.json"), CONFIRMATIONS: "0", POLL_SECONDS: "0.05", ...env,
        },
    });
    for (const stream of [watcher.stdout!, watcher.stderr!]) stream.on("data", (chunk) => (output += chunk));
    return new Promise((ok) => watcher!.on("close", ok));
}
const until = (check: () => unknown) => expect.poll(() => Boolean(check()), { timeout: 25_000, interval: 20 }).toBe(true);
const lastBlock = () => (existsSync(join(dir, "state.json")) ? Number(JSON.parse(readFileSync(join(dir, "state.json"), "utf8")).lastBlock) : null);
const saved = (block: number) => writeFileSync(join(dir, "state.json"), JSON.stringify({ lastBlock: String(block) }));
/** The messages about transactions, in the order Discord got them. */
const about = (...names: string[]) => sent.flatMap((text) => names.filter((name) => text.includes(tx(name))));

describe("the watcher", { timeout: 40_000 }, () => {
    it("reports a transaction once Discord takes it, and finishes the block only then", async () => {
        saved(100);
        emit(103, "gift", GIFTS, "gifted", { from: SOMEONE, id: 7n, amount: 5n });
        epochPosted(104, "epoch");
        head = 110;
        refuses = (text) => text.includes(tx("gift"));
        void start();
        await until(() => refused > 10); // five attempts each time it scans the range
        expect(lastBlock()).toBe(100);
        expect(output).toContain("Discord did not take a message (HTTP 429, attempt 5 of 5)");
        refuses = () => false;
        await until(() => lastBlock() === 110);
        expect(about("gift", "epoch")).toEqual(["epoch", "gift"]);
    });

    it("says that it is blind without the RPC key", async () => {
        saved(100);
        void start({}, 20_000);
        await until(() => sent.length === 1);
        rpcDown = true;
        await until(() => sent.length === 2);
        expect(sent[1]).toContain("**Normies watcher is blind**");
        expect(sent[1]).toContain("/v2/<redacted>");
        expect(sent.join()).not.toContain(RPC_KEY);
        rpcDown = false;
        await until(() => sent.length === 3);
        expect(sent[2]).toContain("recovered");
    });

    it("does not start without a webhook, or from a state file it cannot read", async () => {
        expect(await start({ DISCORD_WEBHOOK_URL: "" })).toBe(1);
        expect(output).toContain("DISCORD_WEBHOOK_URL is not set");

        writeFileSync(join(dir, "state.json"), "");
        expect(await start()).toBe(1);
        expect(sent.at(-1)).toMatch(/state\.json cannot be read, so the last finished block is unknown/);

        head = 110;
        epochPosted(95, "epoch");
        void start({ WATCH_FROM_BLOCK: "90" });
        await until(() => lastBlock() === 110);
        expect(about("epoch")).toEqual(["epoch"]);
    });

    it("keeps one message short: repeats share a line, and long lists are cut", async () => {
        saved(100);
        for (let i = 0; i < 500; i++) emit(105, "one", POOL, "handover", { pendingOwner: SOMEONE });
        for (let i = 0; i < 50; i++) emit(105, "one", GIFTS, "gifted", { from: SOMEONE, id: BigInt(i), amount: 5n });
        epochPosted(105, "one");
        head = 110;
        void start();
        await until(() => lastBlock() === 110);
        const text = sent.slice(1).join("");
        expect(text).toMatch(/^<@1> \*\*URGENT\*\* .*\nNormiesRevenuePool\.EpochPosted\(epochId=3/);
        expect(text).toContain(`NormiesRevenuePool.OwnershipHandoverRequested(pendingOwner=${SOMEONE}) x500\n`);
        expect(text).toContain("\nand 22 more, see the transaction\n");
        expect(text.split("Expected only from the monthly job")).toHaveLength(2);
        expect(text.split("Anyone can request this")).toHaveLength(2);
        expect(sent.length).toBeLessThan(6);
    });

    it("treats a role update that changed nothing as a notice", async () => {
        saved(100);
        roles = 4n;
        emit(105, "same", POOL, "roles", { user: SOMEONE, roles: 4n });
        emit(106, "removed", POOL, "roles", { user: SOMEONE, roles: 0n });
        head = 110;
        void start();
        await until(() => lastBlock() === 110);
        const [removed, same] = sent.slice(1);
        expect(removed).toMatch(/URGENT[^]*roles=0\)\n/);
        expect(same).toMatch(/Notice[^]*roles=4\) \(no change\)\n/);
    });

    it("tells the pool's events from the Arena's of the same name", async () => {
        saved(100);
        emit(105, "arena sweep", ARENA, "arenaSwept", { to: SOMEONE, amount: 9n });
        emit(106, "pool sweep", POOL, "poolSwept", { epochId: 1n, returnedToPool: 9n });
        emit(107, "arena withdrawal", ARENA, "arenaWithdrawn", { id: 1n, to: SOMEONE, amount: 9n });
        head = 110;
        void start();
        await until(() => lastBlock() === 110);
        expect(about("arena sweep", "pool sweep", "arena withdrawal")).toEqual(["arena sweep"]);
        expect(sent[1]).toMatch(/URGENT[^]*NormiesArenaStorage\.Swept\(to=0x0+aBc, amount=9\)/);
    });
});
