import { beforeAll, describe, expect, it, vi } from "vitest";

// Config is evaluated at import time: point everything at fake hosts before the routes load.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";

const ZERO = "0x0000000000000000000000000000000000000000";

// The indexer knows Normie #7 and its canvas, and has no agent binding for it.
const ponder: Record<string, unknown> = {
    "/token-data/7": { tokenId: "7", rawImageData: `0x${"00".repeat(200)}`, traitsHex: `0x${"00".repeat(8)}` },
    "/canvas-state/7": {
        tokenId: "7", actionPoints: "0", customized: false, delegate: ZERO, delegateSetBy: ZERO, latestTransformBitmap: null,
        gridSize: 40, baseCleared: false, migrated: true, lockedPixels: 0, blockNumber: "90", timestamp: "1", txHash: "0x01",
    },
    "/transforms/7": [],
    "/agent-binding/0x9eb6e2025b64f340691e424b7fe7022ffde12438/7": { binding: null },
};

beforeAll(() => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        const body = ponder[url.pathname];
        if (body === undefined) return Response.json({ error: `not found: ${url.pathname}` }, { status: 404 });
        return Response.json(body);
    });
});

/** NormiesAgentMetadata.sol serves these two URLs for every Normie, and nothing can change them after deployment. */
describe("the on-chain endpoints of a Normie that is not registered as an agent", () => {
    it("answer with its persona and its agent card", async () => {
        const { agents } = await import("../src/routes/agents.js");

        const persona = await agents.request("/persona-preview/7");
        expect(persona.status).toBe(200);
        const { name } = (await persona.json()) as { name: string };
        expect(name).toBeTruthy();

        const card = await agents.request("/agent-card/7");
        expect(card.status).toBe(200);
        expect(await card.json()).toMatchObject({ name, iconUrl: "https://api.normies.art/agents/image/7" });

        // The registration record itself still exists only for registered agents.
        expect((await agents.request("/info/7")).status).toBe(404);
        // The first import loads most of the API, which takes a few seconds on a busy machine.
    }, 20_000);
});
