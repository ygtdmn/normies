import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.OPENSEA_API_KEY = "test";
process.env.ADMIN_KEY = "right-key";
process.env.RARITY_LISTINGS_REFRESH_MS = "60000";

const NORMIES = "0x9eb6e2025b64f340691e424b7fe7022ffde12438";
const OWNER = "0x00000000000000000000000000000000000000aa";

/** Normies #1 to #6, one level apart, so #6 has rank 1 and #1 rank 6. #2 and #4 have agents, #4 the older one. */
const snapshot = {
    tokens: [1, 2, 3, 4, 5, 6].map((id) => ({
        tokenId: String(id), rawImageData: `0x${"ff".repeat(200)}`, traitsHex: `0x${"00".repeat(8)}`, owner: OWNER,
        canvas: { actionPoints: String(id * 10), customized: false, gridSize: 40, baseCleared: false }, zombie: null, legendaryCanvas: null,
    })),
    burnedTokenIds: [], burnCounts: { direct: {}, recursive: {} }, recursiveBurnHolders: { wallets: [] },
    agentBindings: [["4", "100"], ["2", "200"]].map(([tokenId, timestamp]) => ({ tokenId, timestamp, agentId: tokenId, tokenContract: NORMIES })),
};

type Listed = [tokenId: number, value: string, currency?: string, decimals?: number];
/** What OpenSea answers next: these listings, or an error status. */
let opensea: Listed[] | number;
let app: Hono;
let refresh: () => Promise<void>;
let subscribe: typeof import("../src/services/rarity-listings.js").subscribeListingEvents;

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    opensea = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (input: string) => {
        const url = new URL(input);
        if (url.hostname === "ponder.test") {
            return url.pathname === "/rarity/legendary" ? Response.json({ saved: true }) : Response.json(snapshot);
        }
        if (url.hostname !== "api.opensea.io") throw new Error(`unexpected request to ${url.hostname}`);
        if (typeof opensea === "number") return new Response("busy", { status: opensea });
        return Response.json({
            next: null,
            listings: opensea.map(([tokenId, value, currency = "ETH", decimals = 18]) => ({
                protocol_data: { parameters: { offer: [{ identifierOrCriteria: String(tokenId) }] } },
                price: { current: { value, currency, decimals } },
            })),
        });
    });
    // Collection, listings and open streams live in the modules: every test starts without any.
    vi.resetModules();
    const { rarity } = await import("../src/routes/rarity.js");
    ({ subscribeListingEvents: subscribe } = await import("../src/services/rarity-listings.js"));
    app = new Hono().route("/rarity", rarity);
    refresh = async () => {
        vi.advanceTimersByTime(60_000);
        await settle();
    };
});

afterEach(async () => {
    const { closeListingStreams } = await import("../src/lib/listing-stream.js");
    closeListingStreams();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

const eth = (amount: number) => String(BigInt(amount * 1000) * 10n ** 15n);

async function list(query: string) {
    const res = await app.request(`/rarity/normies?${query}`);
    const body = (await res.json()) as Record<string, any>;
    return { status: res.status, body, ids: body.items?.map((item: { id: number }) => item.id) as number[] };
}

/** Starts the listings with what OpenSea has now. */
async function start() {
    await list("");
    await settle();
}

describe("GET /rarity/normies", () => {
    it("sorts by price with unlisted Normies last in both orders", async () => {
        opensea = [[1, eth(3)], [4, eth(1)], [2, eth(2)]];
        await start();
        expect((await list("sort=price")).ids).toEqual([4, 2, 1, 6, 5, 3]);
        expect((await list("sort=price|desc")).ids).toEqual([1, 2, 4, 6, 5, 3]);
    });

    it("sorts by awakening with Normies that have no agent last in both orders", async () => {
        expect((await list("sort=awake_registered|asc")).ids).toEqual([4, 2, 6, 5, 3, 1]);
        expect((await list("sort=awake_registered|desc")).ids).toEqual([2, 4, 6, 5, 3, 1]);
    });

    it("applies every trait filter", async () => {
        const ids = async (query: string) => (await list(`sort=id&${query}`)).ids;
        expect(await ids("trait_Level_min=3")).toEqual([2, 3, 4, 5, 6]);
        expect(await ids("trait_level_min=3&trait_Level_max=5")).toEqual([2, 3, 4]);
        expect(await ids("trait_Action_Points=20, 50")).toEqual([2, 5]);
        expect(await ids("trait_Action_Points=20,50&trait_Action_Points=50,60")).toEqual([5]);
        expect(await ids("trait_Nothing=1")).toEqual([]);
        expect(await ids("trait_Level=")).toEqual([1, 2, 3, 4, 5, 6]);
        expect(await ids("px_tier=high")).toEqual([1, 2, 3, 4, 5, 6]);
        expect(await ids("px_tier=low,mid")).toEqual([]);
    });

    it("counts a repeated filter once and refuses more than 40 different ones", async () => {
        const many = (count: number, value: (i: number) => number) =>
            Array.from({ length: count }, (_, i) => `trait_Level_min=${value(i)}`).join("&");
        expect((await list(`sort=id&${many(400, () => 6)}`)).ids).toEqual([5, 6]);
        expect((await list(`sort=id&${many(40, (i) => i - 33)}`)).ids).toEqual([5, 6]);
        expect((await list(many(41, (i) => i))).status).toBe(400);
        expect((await app.request(`/rarity/historical/100/normies?${many(41, (i) => i)}`)).status).toBe(400);
    });

    it("keeps its lookup table out of the response", async () => {
        await list("trait_Level_min=1");
        const detail = (await (await app.request("/rarity/normie/2")).json()) as object;
        expect(Object.keys(detail).sort()).toEqual(
            ["agentName", "agentOrder", "agentTotal", "attributes", "awake", "id", "name", "openseaUrl", "owner", "rank", "rarityScore", "traitBreakdown"],
        );
    });
});

describe("OpenSea listings", () => {
    it("leaves out other currencies, also for the floor", async () => {
        opensea = [[1, "900000000", "USDC", 6], [2, eth(0.5), "WETH"], [3, eth(1)], [4, "100000", "USDC", 6], [4, eth(2)]];
        await start();
        const { body, ids } = await list("listed=1&sort=price");
        expect(ids).toEqual([2, 3, 4]);
        expect(body.items.map((item: any) => item.listing.priceEth)).toEqual([0.5, 1, 2]);
        expect(body.floorPrice).toBe(0.5);
    });

    it("are not announced as new when the first refresh failed", async () => {
        opensea = 429;
        await start();
        expect(console.error).toHaveBeenCalledTimes(1);
        const events: unknown[] = [];
        subscribe((event) => events.push(event));

        opensea = [[1, eth(1)], [2, eth(2)]];
        await refresh();
        expect(events).toEqual([]);
        expect((await list("listed=1&sort=id")).ids).toEqual([1, 2]);

        opensea = [[1, eth(1)], [2, eth(3)], [3, eth(1)]];
        await refresh();
        expect(events).toEqual([
            { event: "listed", tokenId: 2, priceEth: 3 },
            { event: "listed", tokenId: 3, priceEth: 1 },
        ]);
    });
});

describe("GET /rarity/listings/stream", () => {
    const open = (address: string, init: RequestInit = {}) =>
        app.request("/rarity/listings/stream", { ...init, headers: { "x-real-ip": address } });

    it("delivers every event of a large refresh", async () => {
        const { listingEventStream } = await import("../src/lib/listing-stream.js");
        let emit!: (event: unknown) => void;
        const reader = listingEventStream(new AbortController().signal, (listener) => {
            emit = listener;
            return () => {};
        }).getReader();
        const read = async () => new TextDecoder().decode((await reader.read()).value);
        expect(await read()).toBe(":ok\n\n");
        const events = Array.from({ length: 200 }, (_, tokenId) => ({ event: "sold", tokenId, priceEth: null }));
        events.forEach(emit);
        const text = await read();
        expect(text.endsWith("\n\n")).toBe(true);
        expect(text.trim().split("\n\n").map((message) => JSON.parse(message.slice("data: ".length)))).toEqual(events);
        emit({ event: "sold", tokenId: 1, priceEth: null });
        expect(await read()).toBe('data: {"event":"sold","tokenId":1,"priceEth":null}\n\n');
    });

    it("still closes for a client that does not read", async () => {
        const { listingEventStream } = await import("../src/lib/listing-stream.js");
        const unsubscribe = vi.fn();
        listingEventStream(new AbortController().signal, () => unsubscribe);
        vi.advanceTimersByTime(63 * 15_000);
        expect(unsubscribe).not.toHaveBeenCalled();
        vi.advanceTimersByTime(15_000);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("opens five per address, and frees the place of a closed one", async () => {
        const streams = await Promise.all(Array.from({ length: 5 }, () => open("192.0.2.1")));
        expect(streams.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
        const sixth = await open("192.0.2.1");
        expect([sixth.status, sixth.headers.get("retry-after")]).toEqual([429, "30"]);
        expect((await open("192.0.2.2")).status).toBe(200);
        await streams[0].body!.cancel();
        expect((await open("192.0.2.1")).status).toBe(200);
    });

    it("answers 503 when all places are taken", async () => {
        for (let i = 0; i < 200; i++) expect((await open(`192.0.2.${i}`)).status).toBe(200);
        expect((await open("198.51.100.1")).status).toBe(503);
    });

    it("a HEAD request takes no place", async () => {
        for (let i = 0; i < 6; i++) expect((await open("192.0.2.1", { method: "HEAD" })).status).toBe(200);
        expect((await open("192.0.2.1")).status).toBe(200);
    });
});

it("PUT /rarity/admin/legendary takes the admin key only", async () => {
    const put = async (key?: string) =>
        (await app.request("/rarity/admin/legendary", {
            method: "PUT", body: JSON.stringify({ current: [], upcoming: [] }), headers: key === undefined ? {} : { "x-admin-key": key },
        })).status;
    expect(await put()).toBe(401);
    expect(await put("")).toBe(401);
    expect(await put("wrong-key")).toBe(401);
    expect(await put("right-key-and-more")).toBe(401);
    expect(await put("right-key")).toBe(200);
});
