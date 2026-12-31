import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.OPENSEA_API_KEY = "";

const HEAD = 24_000_000;
const MINUTE = 60_000;

const chain = vi.hoisted(() => ({ getBlockNumber: vi.fn() }));
vi.mock("../src/services/chain.js", () => ({ publicClient: chain }));

/** Snapshots the indexer was asked for and has not answered yet. */
let pending: { block: string; answer: (response?: Response) => void }[];
let app: Hono;
/** How far the caches' clock is ahead. */
let later: number;

beforeEach(async () => {
    pending = [];
    later = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + later);
    vi.spyOn(console, "error").mockImplementation(() => {});
    chain.getBlockNumber.mockReset().mockResolvedValue(BigInt(HEAD));
    vi.stubGlobal("fetch", (input: string) => new Promise<Response>((resolve) => {
        const block = /^\/rarity\/snapshot\/block\/(\d+)$/.exec(new URL(input).pathname)![1];
        const body = {
            blockNumber: block, historical: true, tokens: [], burnedTokenIds: [], agentBindings: [],
            burnCounts: { direct: {}, recursive: {} }, recursiveBurnHolders: { wallets: [] },
        };
        pending.push({ block, answer: (response = Response.json(body)) => resolve(response) });
    }));
    // Collections and builds live in the module: every test starts without any.
    vi.resetModules();
    const { rarity } = await import("../src/routes/rarity.js");
    const { errorHandler } = await import("../src/middleware/error-handler.js");
    app = new Hono().route("/rarity", rarity);
    app.onError(errorHandler);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** Longer than the millisecond the caches read their clock for. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

async function stats(block: number | string) {
    const res = await app.request(`/rarity/historical/${block}/stats`);
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, blockNumber: body.blockNumber, retryAfter: res.headers.get("retry-after") };
}

/** Asks for a block and lets the indexer answer if it is asked. Returns how often it was. */
async function load(block: number): Promise<number> {
    const before = pending.length;
    const request = stats(block);
    await settle();
    for (const one of pending.slice(before)) one.answer();
    expect(await request).toMatchObject({ status: 200, blockNumber: String(block) });
    return pending.length - before;
}

describe("/rarity/historical/:blockNumber", () => {
    it("requests for the same block share one build", async () => {
        const all = Promise.all([stats(100), stats(100), stats(100)]);
        await settle();
        expect(pending.map((p) => p.block)).toEqual(["100"]);
        pending[0].answer();
        expect((await all).map((r) => r.status)).toEqual([200, 200, 200]);
    });

    it("builds one block at a time, also after one that failed", async () => {
        const all = Promise.all([stats(100), stats(200), stats(300)]);
        await settle();
        expect(pending.map((p) => p.block)).toEqual(["100"]);
        pending[0].answer(new Response("busy", { status: 503 }));
        await settle();
        expect(pending.map((p) => p.block)).toEqual(["100", "200"]);
        pending[1].answer();
        await settle();
        pending[2].answer();
        expect((await all).map((r) => r.status)).toEqual([502, 200, 200]);
    });

    it("asks callers to come back when ten blocks are waiting", async () => {
        const waiting = Array.from({ length: 10 }, (_, i) => stats(i + 1));
        await settle();
        expect(await stats(11)).toMatchObject({ status: 503, retryAfter: "10" });
        const same = stats(3);
        for (let i = 0; i < 10; i++) {
            pending[i].answer();
            await settle();
        }
        expect((await Promise.all([...waiting, same])).every((r) => r.status === 200)).toBe(true);
        expect(await load(11)).toBe(1);
    });

    it("keeps the last eight blocks", async () => {
        for (let block = 1; block <= 9; block++) expect(await load(block)).toBe(1);
        expect(await load(9)).toBe(0);
        expect(await load(2)).toBe(0);
        expect(await load(1)).toBe(1);
    });

    it("reads a recent block again after a minute, and a settled one after an hour", async () => {
        const recent = HEAD - 7_199;
        const settled = HEAD - 7_200;
        await load(recent);
        await load(settled);
        later = 2 * MINUTE;
        await settle();
        expect(await load(recent)).toBe(1);
        expect(await load(settled)).toBe(0);
        later = 61 * MINUTE;
        await settle();
        expect(await load(settled)).toBe(1);
    });

    it("refuses a block the chain has not reached", async () => {
        expect((await stats(HEAD + 26)).status).toBe(400);
        expect((await stats("9".repeat(60))).status).toBe(400);
        expect((await stats("abc")).status).toBe(400);
        expect(pending).toEqual([]);
        expect(await load(HEAD + 25)).toBe(1);

        chain.getBlockNumber.mockResolvedValue(BigInt(HEAD + 100));
        expect(await load(HEAD + 26)).toBe(1);
    });

    it("asks the node only for blocks above the last known head, and works without it", async () => {
        chain.getBlockNumber.mockRejectedValue(new Error("HTTP request failed"));
        expect(await load(50)).toBe(1);
        chain.getBlockNumber.mockResolvedValue(BigInt(HEAD));
        await load(60);
        chain.getBlockNumber.mockClear();
        await load(70);
        expect(chain.getBlockNumber).not.toHaveBeenCalled();
    });
});
