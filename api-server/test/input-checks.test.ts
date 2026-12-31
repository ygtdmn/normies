import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.OPENSEA_API_KEY = "";
process.env.ZOMBIE_ADDRESS = "0x0000000000000000000000000000000000000001";
process.env.ZOMBIE_STORAGE_ADDRESS = "0x0000000000000000000000000000000000000002";

const { parseTokenId } = await import("../src/lib/validation.js");
const { errorHandler } = await import("../src/middleware/error-handler.js");
const { NORMIES_ADDRESS } = await import("../src/config.js");
const { history } = await import("../src/routes/history.js");
const { zombies } = await import("../src/routes/zombies.js");
const { agents } = await import("../src/routes/agents.js");
const { rarity } = await import("../src/routes/rarity.js");

const app = new Hono().route("/history", history).route("/zombies", zombies).route("/agents", agents).route("/rarity", rarity);
app.get("/fails", (c) => {
    throw new Error(c.req.query("message"));
});
app.onError(errorHandler);

const ADDRESS = "0x00000000000000000000000000000000000000AA";
const OTHER_COLLECTION = "0x00000000000000000000000000000000000000cc";

/** Indexer answers by path; anything else is its 404. */
let answers: Record<string, unknown>;
let asked: { path: string; body: unknown }[];

beforeEach(() => {
    answers = {};
    asked = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        asked.push({ path: url.pathname + url.search, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        const answer = answers[url.pathname];
        if (answer instanceof Response) return answer;
        if (answer === undefined) return Response.json({ error: "not found" }, { status: 404 });
        return Response.json(answer);
    });
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

async function read(request: Response | Promise<Response>) {
    const res = await request;
    return { status: res.status, body: (await res.json()) as Record<string, any> };
}
const get = (path: string) => read(app.request(path));

describe("parseTokenId", () => {
    it("reads 0 to 9999", () => {
        for (const [raw, tokenId] of [["0", 0], ["7", 7], ["0042", 42], ["9999", 9999]] as const) {
            expect(parseTokenId(raw)).toEqual({ tokenId });
        }
    });

    it("refuses everything that is not a plain number in range", () => {
        for (const raw of ["", " ", "10000", "-1", "+7", "1e3", "0x10", "5.0", "1,2", "abc"]) {
            expect(parseTokenId(raw), raw).toHaveProperty("error");
        }
    });
});

describe("addresses in a path", () => {
    it("are passed on when they are an address", async () => {
        answers[`/burns/address/${ADDRESS}`] = [];
        answers[`/zombies/wallet/${ADDRESS.toLowerCase()}`] = [];
        expect((await get(`/history/burns/address/${ADDRESS}?limit=5`)).status).toBe(200);
        expect((await get(`/zombies/wallet/${ADDRESS}`)).status).toBe(200);
        expect(asked.map((a) => a.path)).toEqual([
            `/burns/address/${ADDRESS}?limit=5&offset=0`,
            `/zombies/wallet/${ADDRESS.toLowerCase()}?limit=50&offset=0`,
        ]);
    });

    it("are a 400 without asking the indexer when they are not", async () => {
        for (const value of ["nope", "0x12", `${ADDRESS}0`, `${ADDRESS}%20`, "name.eth"]) {
            expect((await get(`/history/burns/address/${value}`)).status, value).toBe(400);
            expect((await get(`/zombies/wallet/${value}`)).status, value).toBe(400);
        }
        expect(asked).toEqual([]);
    });
});

it("wallet_ids ignores what is not a token id", async () => {
    const token = (tokenId: string) => ({ tokenId, rawImageData: `0x${"ff".repeat(200)}`, traitsHex: `0x${"00".repeat(8)}`, owner: ADDRESS, canvas: null, zombie: null, legendaryCanvas: null });
    answers["/rarity/snapshot"] = {
        tokens: ["0", "7", "8"].map(token), burnedTokenIds: [], burnCounts: { direct: {}, recursive: {} }, recursiveBurnHolders: { wallets: [] }, agentBindings: [],
    };
    const ids = async (walletIds: string) =>
        (await get(`/rarity/normies?sort=id&wallet_ids=${encodeURIComponent(walletIds)}`)).body.items.map((t: { id: number }) => t.id);
    expect(await ids("7, 8")).toEqual([7, 8]);
    expect(await ids("7,,x")).toEqual([7]);
    expect(await ids("0,7,")).toEqual([0, 7]);
});

it("a version that is not a whole number is a 400", async () => {
    for (const version of ["-1", "abc", "1.5"]) {
        for (const leaf of ["pixels", "image.svg", "image.png"]) {
            expect((await get(`/history/normie/5/version/${version}/${leaf}`)).status, version).toBe(400);
        }
    }
    expect(asked).toEqual([]);
});

describe("errors", () => {
    const fails = (message: string) => get(`/fails?message=${encodeURIComponent(message)}`);

    it("a failing indexer is a 502 with a fixed message", async () => {
        expect(await fails('Ponder API 500: {"error":"details"}')).toEqual({ status: 502, body: { error: "Indexer unavailable" } });
        answers["/agent-bindings/count"] = new Response("details", { status: 500 });
        expect(await get("/agents/count")).toEqual({ status: 502, body: { error: "Indexer lookup failed" } });
    });

    it("what the indexer does not know is a 404", async () => {
        expect((await fails("Ponder API 404: nothing")).status).toBe(404);
        expect((await fails("Token 7 is not a zombie")).status).toBe(404);
    });

    it("a contract call that fails is a server error, not a missing token", async () => {
        expect((await fails('The contract function "burnTiers" reverted.')).status).toBe(500);
    });
});

describe("GET /agents/by-agent-id/:agentId/info", () => {
    const binding = (agentId: string, tokenContract: string) => ({
        binding: { id: agentId, agentId, standard: 0, tokenContract, tokenId: "42", registeredBy: ADDRESS, blockNumber: "1", timestamp: "1700000000", txHash: "0x01" },
    });

    it("answers for a Normie's agent, with the agent that was asked for", async () => {
        answers["/agent/900"] = binding("900", NORMIES_ADDRESS.toLowerCase());
        answers["/token-data/42"] = { tokenId: "42", rawImageData: `0x${"00".repeat(200)}`, traitsHex: `0x${"00".repeat(8)}` };
        answers["/canvas-state/42"] = { tokenId: "42", actionPoints: "0", customized: false };
        answers["/transforms/42"] = [];
        const { status, body } = await get("/agents/by-agent-id/900/info");
        expect(status).toBe(200);
        expect(body).toMatchObject({ agentId: "900", tokenId: "42", type: "Human", registeredAt: "2023-11-14T22:13:20.000Z" });
    });

    it("is a 404 for an agent of another collection", async () => {
        answers["/agent/777"] = binding("777", OTHER_COLLECTION);
        // Normie #42 has an agent of its own.
        answers[`/agent-binding/${NORMIES_ADDRESS.toLowerCase()}/42`] = binding("5", NORMIES_ADDRESS.toLowerCase());
        expect(await get("/agents/by-agent-id/777/info")).toEqual({ status: 404, body: { error: "Agent not found" } });
    });
});

describe("POST /agents/binding/batch", () => {
    const post = (body: unknown) => read(app.request("/agents/binding/batch", { method: "POST", body: JSON.stringify(body) }));

    it("looks up number and string ids", async () => {
        answers["/agent-binding/batch"] = { bindings: { "7": { agentId: "1" } } };
        expect(await post({ tokenIds: [7, "8"] })).toEqual({ status: 200, body: { bindings: { "7": { agentId: "1" } } } });
        expect(asked[0].body).toMatchObject({ tokenIds: ["7", "8"] });
    });

    it("answers an empty or missing list itself", async () => {
        for (const body of [{}, null, { tokenIds: [] }, { tokenIds: "7" }]) {
            expect(await post(body)).toEqual({ status: 200, body: { bindings: {} } });
        }
        expect(asked).toEqual([]);
    });

    it("refuses ids that are not token ids, and more than 1000", async () => {
        for (const tokenIds of [[null], [7, "x"], [10_000], Array(1001).fill(7)]) {
            expect((await post({ tokenIds })).status).toBe(400);
        }
        expect(asked).toEqual([]);
    });
});

describe("agent name search", () => {
    afterEach(() => vi.useRealTimers());

    it("is never more than five minutes behind, and keeps the previous list when a rebuild fails", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const { getAgentIndex } = await import("../src/services/agent-search-index.js");
        const list = (agentId: string) => ({ bindings: [{ agentId, tokenId: agentId, registeredBy: ADDRESS, timestamp: "1", txHash: "0x01" }], hasMore: false });
        const ids = async () => (await getAgentIndex()).map((e) => e.agentId);
        const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

        // Nothing to fall back on yet: the first build's error reaches the caller.
        await expect(getAgentIndex()).rejects.toThrow("Ponder API 404");

        answers["/agent-bindings"] = list("1");
        expect(await ids()).toEqual(["1"]);

        // However long nobody searched, the first search has the agents registered since.
        pass(3 * 60 * 60_000);
        answers["/agent-bindings"] = list("2");
        expect(await ids()).toEqual(["2"]);

        // The rebuild fails: the old list answers, and the next try waits a little.
        pass(5 * 60_000);
        answers["/agent-bindings"] = new Response("busy", { status: 503 });
        expect(await ids()).toEqual(["2"]);
        answers["/agent-bindings"] = list("3");
        asked = [];
        expect(await ids()).toEqual(["2"]);
        expect(asked).toEqual([]);

        pass(30_000);
        expect(await ids()).toEqual(["3"]);
    });
});
