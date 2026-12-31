import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.ZOMBIE_ADDRESS = "0x0000000000000000000000000000000000000001";
process.env.ZOMBIE_STORAGE_ADDRESS = "0x0000000000000000000000000000000000000002";
process.env.CANVAS_V2_ADDRESS = "0x0000000000000000000000000000000000000003";
process.env.CANVAS_STORAGE_V2_ADDRESS = "0x0000000000000000000000000000000000000004";
process.env.MARKET_ADDRESS = "0x0000000000000000000000000000000000000005";

const chain = vi.hoisted(() => ({ multicall: vi.fn(), readContract: vi.fn(), getTransactionReceipt: vi.fn() }));
vi.mock("../src/services/chain.js", () => ({ publicClient: chain }));

const TREASURY = "0x00000000000000000000000000000000000000dd";

/** A bitmap of `bytes` bytes that starts with `head` (hex), the rest off. */
const bitmap = (head: string, bytes = 200) => `0x${head.padEnd(bytes * 2, "0")}`;

type Answer = unknown | (() => unknown);
/** Indexer answers by path; anything else is its 404. A function runs on every request. */
let answers: Record<string, Answer>;
let asked: string[];
let app: Hono;

beforeEach(async () => {
    answers = {};
    asked = [];
    chain.multicall.mockReset();
    chain.readContract.mockReset();
    chain.getTransactionReceipt.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        asked.push(url.pathname + url.search);
        if (url.pathname.endsWith("/batch")) return batch(url, (JSON.parse(init!.body as string) as { tokenIds: string[] }).tokenIds);
        const entry = answers[url.pathname];
        const answer = await (typeof entry === "function" ? entry(url) : entry);
        if (answer instanceof Response) return answer;
        if (answer === undefined) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(answer);
    });
    // The caches live in the modules: every test starts with empty ones.
    vi.resetModules();
    const { normie } = await import("../src/routes/normie.js");
    const { canvas } = await import("../src/routes/canvas.js");
    const { market } = await import("../src/routes/market.js");
    const { history } = await import("../src/routes/history.js");
    const { agents } = await import("../src/routes/agents.js");
    const { errorHandler } = await import("../src/middleware/error-handler.js");
    app = new Hono().route("/normie", normie).route("/canvas", canvas).route("/market", market).route("/history", history).route("/agents", agents);
    app.onError(errorHandler);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function get(path: string) {
    const res = await app.request(path);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
}
/** The indexer's batch routes: the rows it has, by token id. */
async function batch(url: URL, tokenIds: string[]) {
    const rows: Record<string, unknown> = {};
    for (const id of tokenIds) {
        const entry = answers[url.pathname.replace("batch", id)];
        const answer = await (typeof entry === "function" ? entry(url) : entry);
        if (answer instanceof Response) return answer;
        if (answer !== undefined) rows[id] = answer;
    }
    return Response.json(url.pathname.startsWith("/token-data") ? { tokens: rows } : { states: rows });
}
const pixels = async (path: string) => (await app.request(path)).text();
const busy = () => new Response("busy", { status: 503 });

/** A Normie whose original art is `art`, with `canvas` on top. */
function normieIs(id: number, art: string, canvas: Record<string, unknown> = {}, zombie: Record<string, unknown> = {}) {
    answers[`/token-data/${id}`] = { tokenId: String(id), rawImageData: bitmap(art), traitsHex: `0x${"00".repeat(8)}` };
    answers[`/canvas-state/${id}`] = { tokenId: String(id), actionPoints: "0", customized: false, latestTransformBitmap: null, gridSize: 40, baseCleared: false, ...canvas };
    answers[`/zombie-state/${id}`] = { tokenId: String(id), isZombie: false, bitmap: null, attributesJson: null, blockNumber: null, txHash: null, ...zombie };
}

describe("GET /normie/images", () => {
    it("leaves out an id the indexer does not have", async () => {
        normieIs(1, "80");
        const { status, body } = await get("/normie/images?ids=1,2,x");
        expect(status).toBe(200);
        expect(Object.keys(body.images)).toEqual(["1"]);
    });

    it("reads the state of all ids at once, and only what it does not have yet", async () => {
        const batches = ["/canvas-state/batch", "/token-data/batch", "/zombie-state/batch"];
        const art: Record<number, string> = {};
        for (let id = 0; id < 200; id++) {
            normieIs(id, "80", id % 2 ? { customized: true, latestTransformBitmap: bitmap("40") } : {}, id === 4 ? { isZombie: true, bitmap: bitmap("0f") } : {});
            art[id] = id === 4 ? "00001111" : id % 2 ? "11000000" : "10000000";
        }
        const page = (from: number) => get(`/normie/images?ids=${Array.from({ length: 100 }, (_, i) => from + i).join(",")}`);
        expect(Object.keys((await page(0)).body.images)).toHaveLength(100);
        expect(asked.sort()).toEqual(batches);
        await page(0);
        expect(asked).toHaveLength(3);
        await page(50);
        expect(asked.slice(3).sort()).toEqual(batches);

        const { renderSvg } = await import("../src/lib/svg.js");
        const { images } = (await get("/normie/images?ids=3,4,3,5,6")).body;
        expect(Object.keys(images)).toEqual(["3", "4", "5", "6"]);
        for (const id of [3, 4, 5, 6]) {
            const shown = Uint8Array.from({ length: 200 }, (_, i) => (i === 0 ? Number.parseInt(art[id], 2) : 0));
            expect(images[id], `#${id}`).toBe(renderSvg(shown));
        }
        expect(asked).toHaveLength(6);
    });

    it("reads the state again when it is a minute old, but not the original art", async () => {
        let later = 0;
        const now = performance.now.bind(performance);
        vi.spyOn(performance, "now").mockImplementation(() => now() + later);
        normieIs(1, "80");
        const before = (await get("/normie/images?ids=1")).body.images["1"];
        normieIs(1, "80", { customized: true, latestTransformBitmap: bitmap("40") });
        expect((await get("/normie/images?ids=1")).body.images["1"]).toBe(before);
        // The cache reads its clock once per millisecond.
        await new Promise((resolve) => setTimeout(resolve, 5));
        later = 61_000;
        asked = [];
        expect((await get("/normie/images?ids=1")).body.images["1"]).not.toBe(before);
        expect(asked.sort()).toEqual(["/canvas-state/batch", "/zombie-state/batch"]);
    });

    it("is an error when the indexer cannot answer for one of the ids", async () => {
        normieIs(1, "80");
        for (const answer of [busy, () => new Response("{", { status: 200 }), () => Promise.reject(new Error("timed out"))]) {
            normieIs(3, "80");
            answers["/token-data/3"] = answer;
            expect((await get("/normie/images?ids=1,3")).status).toBe(502);
        }
    });
});

describe("pixel diff", () => {
    // Overlay bits 0 to 3 on, the original has bits 2 to 5.
    const overlay = { customized: true, latestTransformBitmap: bitmap("f0") };

    it("splits the overlay into added and removed pixels", async () => {
        normieIs(7, "3c", overlay);
        expect((await get("/normie/7/canvas/diff")).body).toMatchObject({ gridSize: 40, addedCount: 2, removedCount: 2, netChange: 0 });
    });

    it("counts every pixel on a blank canvas as added, in the persona too", async () => {
        normieIs(7, "3c", { ...overlay, baseCleared: true });
        answers["/transforms/7"] = [];
        expect((await get("/normie/7/canvas/diff")).body).toMatchObject({ addedCount: 4, removedCount: 0, netChange: 4 });
        expect((await get("/agents/persona-preview/7")).body.systemPrompt).toContain("Pixels added: 4, removed: 0, net: 4");
        expect((await pixels("/normie/7/pixels")).slice(0, 8)).toBe("11110000");
    });
});

it("the agent search reads the traits of a page of agents at once", async () => {
    const bindings = Array.from({ length: 250 }, (_, i) => ({ agentId: String(i), tokenId: String(i), registeredBy: TREASURY, timestamp: "1", txHash: "0x01" }));
    for (const { tokenId } of bindings) normieIs(Number(tokenId), "80");
    answers["/agent-bindings"] = (url: URL) => {
        const from = url.searchParams.has("cursor") ? Number(url.searchParams.get("cursor")) + 1 : 0;
        return { bindings: bindings.slice(from, from + 100), hasMore: from + 100 < bindings.length };
    };
    const { items } = (await get("/agents/search?q=e&limit=50")).body;
    expect(items.length).toBeGreaterThan(0);
    expect(items[0].name).toBe((await get(`/agents/identity/${items[0].tokenId}`)).body.name);
    expect(asked.filter((path) => path.startsWith("/token-data/"))).toEqual(Array(3).fill("/token-data/batch"));
});

it("the agent search reads the traits one by one when they cannot be had at once", async () => {
    const bindings = ["1", "2"].map((tokenId) => ({ agentId: tokenId, tokenId, registeredBy: TREASURY, timestamp: "1", txHash: "0x01" }));
    for (const { tokenId } of bindings) {
        normieIs(Number(tokenId), "80");
        const row = answers[`/token-data/${tokenId}`];
        answers[`/token-data/${tokenId}`] = (url: URL) => (url.pathname.endsWith("/batch") ? busy() : row);
    }
    answers["/agent-bindings"] = { bindings, hasMore: false };
    const name = (await get("/agents/identity/1")).body.name as string;
    const { items } = (await get(`/agents/search?q=${encodeURIComponent(name)}`)).body;
    expect(items.map((item: { tokenId: string }) => item.tokenId)).toContain("1");
    expect(asked).toContain("/token-data/batch");
    expect(asked).toContain("/token-data/2");
});

it("the persona counts every version, not one page of them", async () => {
    normieIs(0, "80", { customized: true, latestTransformBitmap: bitmap("40") });
    const all = Array.from({ length: 230 }, (_, i) => ({ id: String(i), changeCount: 1, newPixelCount: 1 }));
    answers["/transforms/0"] = (url: URL) => {
        const offset = Number(url.searchParams.get("offset"));
        return all.slice(offset, offset + Math.min(100, Number(url.searchParams.get("limit"))));
    };
    expect((await get("/agents/persona-preview/0")).body.systemPrompt).toContain("- Transformations: 230");
    await get("/agents/persona-preview/0");
    expect(asked.filter((path) => path.startsWith("/transforms/"))).toHaveLength(3);
});

it("base and overlay share one grid when the canvas is enlarged between the reads", async () => {
    // The caches count from performance.now().
    let later = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, "now").mockImplementation(() => now() + later);
    normieIs(7, "80", { customized: true, latestTransformBitmap: bitmap("40") });
    const at50 = { customized: true, gridSize: 50, latestTransformBitmap: bitmap("80", 313) };
    const token = answers["/token-data/7"];
    // While the original art is on its way, the cached canvas state expires and the canvas grows.
    answers["/token-data/7"] = async () => {
        later = 61_000;
        normieIs(7, "80", at50);
        // The cache reads its clock once per millisecond.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return token;
    };
    const during = await pixels("/normie/7/pixels");
    expect(during).toHaveLength(2500);
    expect(during).toBe(await pixels("/normie/7/pixels"));
    // The overlay's first pixel, and the original's, five cells in from the corner.
    expect([...during].flatMap((on, i) => (on === "1" ? [i] : []))).toEqual([0, 5 * 50 + 5]);
});

describe("a version from the block a Normie became a Zombie in", () => {
    const TX_EDIT = `0x${"11".repeat(32)}`;
    const TX_REVEAL = `0x${"22".repeat(32)}`;
    const version = (blockNumber: string) => {
        answers["/transforms/7/0"] = { transformBitmap: bitmap("01"), gridSize: 40, cleared: false, blockNumber, txHash: TX_EDIT, version: 0 };
        return pixels("/history/normie/7/version/0/pixels").then((p) => p.slice(0, 8));
    };
    const minedAt = (indexes: Record<string, number>) =>
        chain.getTransactionReceipt.mockImplementation(async ({ hash }: { hash: string }) => ({ transactionIndex: indexes[hash] }));

    beforeEach(() => {
        normieIs(7, "80", { customized: true, latestTransformBitmap: bitmap("01") }, { isZombie: true, bitmap: bitmap("40"), blockNumber: "100", txHash: TX_REVEAL });
    });

    it("is drawn on the original when the edit came first, and on the Zombie when it came after", async () => {
        minedAt({ [TX_EDIT]: 3, [TX_REVEAL]: 4 });
        expect(await version("100")).toBe("10000001");
        minedAt({ [TX_EDIT]: 5, [TX_REVEAL]: 4 });
        expect(await version("100")).toBe("01000001");
    });

    it("needs no transaction lookup in any other block", async () => {
        expect(await version("99")).toBe("10000001");
        expect(await version("101")).toBe("01000001");
        expect(chain.getTransactionReceipt).not.toHaveBeenCalled();
    });
});

describe("GET /canvas/status", () => {
    const MINUTE = 60_000;
    const values: Record<string, unknown> = {
        paused: false, maxBurnPercent: 4n, enlargePrice: 900n, blankCanvasPrice: 200n,
        treasuryRecipient: TREASURY, feeBps: 1000, revenueShareBps: 5000,
    };
    type Call = { functionName: string };

    /** viem's multicall: a failed request is one failure per call, unless allowFailure is false. */
    function multicall(fails: (calls: Call[]) => boolean) {
        chain.multicall.mockImplementation(async ({ contracts, allowFailure = true }: { contracts: Call[]; allowFailure?: boolean }) => {
            const error = new Error("HTTP request failed");
            if (fails(contracts)) {
                if (!allowFailure) throw error;
                return contracts.map(() => ({ status: "failure", error, result: undefined }));
            }
            const results = contracts.map((call) => values[call.functionName] ?? 0n);
            return allowFailure ? results.map((result) => ({ status: "success", result })) : results;
        });
    }
    const expected = {
        paused: false, maxBurnPercent: 4, tierThresholds: [490, 890], tierMinPercents: [2, 2, 2],
        pixelMarket: {
            canvasAddress: process.env.CANVAS_V2_ADDRESS, marketAddress: process.env.MARKET_ADDRESS,
            enlargePrices: { "50": 900, "60": 900, "70": 900, "80": 900 }, blankCanvasPrice: 200, treasury: TREASURY,
            market: { paused: false, feeBps: 1000, revenueShareBps: 5000 },
        },
    };

    beforeEach(() => {
        vi.useFakeTimers({ toFake: ["Date"] });
        chain.readContract.mockResolvedValue([[490n, 890n], [2n, 2n, 2n]]);
    });

    it("answers with what the contracts say", async () => {
        multicall(() => false);
        expect(await get("/canvas/status")).toEqual({ status: 200, body: expected });
        expect((await get("/market/status")).body).toEqual(expected.pixelMarket);
    });

    it("is an error, not a set of zeros, when part of it cannot be read", async () => {
        for (const part of ["maxBurnPercent", "feeBps"]) {
            multicall((calls) => calls.some((call) => call.functionName === part));
            expect((await get("/canvas/status")).status, part).toBe(500);
        }
        multicall(() => false);
        expect((await get("/canvas/status")).body).toEqual(expected);
    });

    it("keeps the last status that was read while a refresh fails, and tries again", async () => {
        multicall(() => false);
        await get("/canvas/status");
        vi.setSystemTime(Date.now() + 5 * MINUTE);
        multicall(() => true);
        expect(await get("/canvas/status")).toEqual({ status: 200, body: expected });
        multicall(() => false);
        chain.readContract.mockResolvedValue([[500n, 900n], [2n, 2n, 2n]]);
        expect((await get("/canvas/status")).body.tierThresholds).toEqual([500, 900]);
    });
});
