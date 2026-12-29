import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env. Without an OpenSea key the
// listings stay empty, also when a local .env has one.
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.OPENSEA_API_KEY = "";

const getRaritySnapshot = vi.hoisted(() => vi.fn());
vi.mock("../src/services/ponder-data.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/services/ponder-data.js")>()),
    getRaritySnapshot,
}));

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** The indexer's snapshot with Normie #7 at `level`. */
function snapshot(level: number) {
    return {
        blockNumber: "100",
        tokens: [{
            tokenId: "7",
            rawImageData: `0x${"ff".repeat(200)}`,
            traitsHex: `0x${"00".repeat(8)}`,
            owner: "0x00000000000000000000000000000000000000aa",
            canvas: { actionPoints: String((level - 1) * 10), customized: false, gridSize: 40, baseCleared: false },
            zombie: null,
            legendaryCanvas: null,
        }],
        burnedTokenIds: ["8"],
        burnCounts: { direct: {}, recursive: {} },
        recursiveBurnHolders: { wallets: [] },
        agentBindings: [],
    };
}

let app: Hono;
/** Snapshot reads the indexer has not answered yet. */
let pending: Array<{ answer: (level: number) => void; fail: () => void }>;

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    pending = [];
    getRaritySnapshot.mockReset().mockImplementation(() => new Promise((resolve, reject) => {
        pending.push({
            answer: (level) => resolve(snapshot(level)),
            fail: () => reject(new Error("Ponder API 503: busy")),
        });
    }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    // The collection lives in the module: every test starts without one.
    vi.resetModules();
    const { rarity } = await import("../src/routes/rarity.js");
    const { errorHandler } = await import("../src/middleware/error-handler.js");
    app = new Hono().route("/rarity", rarity);
    app.onError(errorHandler);
});

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

async function read(request: Response | Promise<Response>) {
    const res = await request;
    const body = (await res.json()) as Record<string, any>;
    return { status: res.status, body, level: body.attributes?.find((a: any) => a.trait_type === "Level")?.value };
}
const get = () => read(app.request("/rarity/normie/7"));
const refresh = (id = 7) => read(app.request(`/rarity/normie/${id}/refresh`, { method: "POST" }));

/** Loads the first collection, with Normie #7 at level 1. */
async function load() {
    const first = get();
    await settle();
    pending.shift()!.answer(1);
    expect((await first).level).toBe(1);
    getRaritySnapshot.mockClear();
}

describe("rarity collection", () => {
    it("requests that arrive before the first collection is there share one build", async () => {
        const all = Promise.all([get(), get(), get(), refresh(), refresh()]);
        await settle();
        expect(getRaritySnapshot).toHaveBeenCalledTimes(1);
        pending[0].answer(3);
        expect((await all).map((r) => [r.status, r.level])).toEqual(Array(5).fill([200, 3]));
    });

    it("answers with the previous collection while one refresh runs", async () => {
        await load();
        pass(MINUTE);
        expect((await Promise.all([get(), get(), get()])).map((r) => r.level)).toEqual([1, 1, 1]);
        expect(getRaritySnapshot).toHaveBeenCalledTimes(1);
        pending[0].answer(2);
        await settle();
        expect((await get()).level).toBe(2);
        expect(getRaritySnapshot).toHaveBeenCalledTimes(1);
    });

    it("waits for the build when the previous collection is more than two minutes old", async () => {
        await load();
        pass(2 * MINUTE);
        const late = get();
        await settle();
        pending[0].answer(2);
        expect((await late).level).toBe(2);
    });

    it("a failed first build reaches everyone waiting for it, and the next request builds again", async () => {
        const all = Promise.all([get(), refresh()]);
        await settle();
        pending[0].fail();
        expect((await all).map((r) => r.status)).toEqual([502, 502]);

        const next = get();
        await settle();
        expect(getRaritySnapshot).toHaveBeenCalledTimes(2);
        pending[1].answer(2);
        expect(await next).toMatchObject({ status: 200, level: 2 });
    });

    it("a failed refresh in the background keeps the previous collection, and the next request tries again", async () => {
        await load();
        pass(MINUTE);
        expect((await Promise.all([get(), get(), get()])).map((r) => r.level)).toEqual([1, 1, 1]);
        pending[0].fail();
        await settle();
        expect(console.error).toHaveBeenCalledTimes(1);
        expect(await get()).toMatchObject({ status: 200, level: 1 });
        expect(getRaritySnapshot).toHaveBeenCalledTimes(2);
        pending[1].answer(2);
        await settle();
        expect((await get()).level).toBe(2);
    });
});

describe("POST /rarity/normie/:id/refresh", () => {
    it("rebuilds and answers with the new detail, in the shape of GET /rarity/normie/:id", async () => {
        await load();
        pass(10 * SECOND);
        const refreshed = refresh();
        await settle();
        pending[0].answer(4);
        const r = await refreshed;
        expect(r).toMatchObject({ status: 200, level: 4 });
        expect(r.body).toEqual((await get()).body);
    });

    it("refreshes that overlap share one build", async () => {
        await load();
        pass(10 * SECOND);
        const all = Promise.all([refresh(), refresh(), refresh(8), refresh(9)]);
        await settle();
        expect(getRaritySnapshot).toHaveBeenCalledTimes(1);
        pending[0].answer(2);
        // #8 is burned and #9 is not in the snapshot.
        expect((await all).map((r) => r.status)).toEqual([200, 200, 410, 404]);
    });

    it("answers from a collection younger than ten seconds without building", async () => {
        await load();
        pass(10 * SECOND - 1);
        expect(await refresh()).toMatchObject({ status: 200, level: 1 });
        expect(getRaritySnapshot).not.toHaveBeenCalled();
    });

    it("a failed refresh is an error, and the collection stays", async () => {
        await load();
        pass(10 * SECOND);
        const refreshed = refresh();
        await settle();
        pending[0].fail();
        expect((await refreshed).status).toBe(502);
        expect(await get()).toMatchObject({ status: 200, level: 1 });
    });
});
