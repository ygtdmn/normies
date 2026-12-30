import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearTables, seed } from "./helpers/ponder.js";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";

vi.mock("ponder:schema", async () => ({ default: await import("../indexer/ponder.schema.js") }));
vi.mock("ponder:api", async () => ({ db: (await import("./helpers/ponder.js")).readDb }));
vi.mock("../src/services/rarity-listings.js", () => ({
    getListingSnapshot: () => new Map(),
    getListingsStatus: () => ({ listed: 0, floorPrice: null, openseaConnected: false, lastFetch: null }),
}));

const schema = await import("../indexer/ponder.schema.js");
const { default: indexer } = await import("../indexer/src/api/index.js");
const { NORMIES_ADDRESS } = await import("../src/config.js");

const OWNER = "0x00000000000000000000000000000000000000a1";
const at = { blockNumber: 100n, timestamp: 1200n, txHash: `0x${"11".repeat(32)}` };
const bitmap = (head: string) => `0x${head.padEnd(400, "0")}`;

beforeEach(() => {
    clearTables();
    const ids = [0n, 1n, 2n, 3n, 4n, 5n];
    seed(schema.tokenData, ids.map((tokenId) => ({ tokenId, rawImageData: bitmap(`ff0${tokenId}`), traitsHex: `0x000102030405060${tokenId}`, ...at })));
    seed(schema.normieOwner, ids.map((tokenId) => ({ tokenId, owner: OWNER })));
    seed(schema.canvasTokenState, ids.map((tokenId) => ({
        tokenId, actionPoints: tokenId * 25n, customized: tokenId === 1n, delegate: OWNER, delegateSetBy: OWNER,
        latestTransformBitmap: tokenId === 1n ? bitmap("ffff") : null, gridSize: tokenId === 1n ? 60 : 40, baseCleared: tokenId === 1n, ...at,
    })));
    const zombie = { isZombie: true, attributesJson: '{"trait_type":"Type","value":"Zombie"}', qualifyingWallet: OWNER, ...at };
    seed(schema.zombieTokenState, [
        { tokenId: 2n, bitmap: bitmap("7"), ...zombie },
        { tokenId: 3n, bitmap: bitmap("0"), ...zombie },
        // Not a Zombie (yet): its own art counts.
        { tokenId: 4n, bitmap: bitmap("1"), ...zombie, isZombie: false },
    ]);
    seed(schema.legendaryCanvasTrait, [{ tokenId: 4n, isLegendary: true, artistName: "An artist", operator: OWNER, ...at }]);
    const tokenContract = NORMIES_ADDRESS.toLowerCase();
    seed(schema.agentBinding, [
        { id: "a", agentId: 9n, standard: 0, tokenContract, tokenId: 5n, registeredBy: OWNER, ...at },
        { id: "b", agentId: 8n, standard: 0, tokenContract, tokenId: 0n, registeredBy: OWNER, ...at, timestamp: 1300n },
        { id: "c", agentId: 7n, standard: 0, tokenContract: OWNER, tokenId: 1n, registeredBy: OWNER, ...at },
    ]);
});

/** Every Normie of the API's rarity collection, read from this indexer. */
async function collection(answer: (path: string) => Response | Promise<Response>) {
    vi.resetModules();
    vi.stubGlobal("fetch", async (input: string) => answer(input.slice("http://ponder.test".length)));
    const { getRarityNormie } = await import("../src/services/rarity-data.js");
    const normies = [];
    for (let id = 0; id < 6; id++) normies.push((await getRarityNormie(id)).body);
    vi.unstubAllGlobals();
    return normies as { attributes: { trait_type: string; value: unknown }[] }[];
}

describe("the live rarity snapshot", () => {
    it("gives the same collection from the slim rows as from the full ones", async () => {
        const asked: string[] = [];
        const slim = await collection((path) => (asked.push(path), indexer.request(path)));
        // An indexer that does not know `slim` yet.
        const full = await collection((path) => indexer.request(path.replace("&slim=1", "")));
        expect(slim).toEqual(full);
        expect(asked).toEqual([`/rarity/snapshot?tokenContract=${NORMIES_ADDRESS.toLowerCase()}&slim=1`]);

        const pixels = slim.map((n) => n.attributes.find((a) => a.trait_type === "Pixel Count")!.value);
        expect(pixels).toEqual([8, 9, 3, 0, 9, 10]);
    });

    it("has no bitmaps in the slim rows, and everything in the full ones", async () => {
        const read = async (query: string) => (await indexer.request(`/rarity/snapshot${query}`)).text();
        expect(await read("?slim=1")).not.toContain("00".repeat(100));
        const { tokens, agentBindings } = JSON.parse(await read(""));
        expect(tokens[1]).toMatchObject({ rawImageData: bitmap("ff01"), canvas: { latestTransformBitmap: bitmap("ffff"), delegate: OWNER } });
        expect(tokens[1]).not.toHaveProperty("displayPixelCount");
        expect(tokens[2].zombie.bitmap).toBe(bitmap("7"));
        expect(agentBindings).toHaveLength(3);
        expect(agentBindings[0]).toMatchObject({ agentId: "9", registeredBy: OWNER });
    });
});
