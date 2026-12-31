import { beforeEach, describe, expect, it, vi } from "vitest";
import { statements } from "./helpers/pg.js";
import { clearTables, seed } from "./helpers/ponder.js";

const MARKET = "0x00000000000000000000000000000000000000e1";
const ARENA = "0x00000000000000000000000000000000000000e2";
const ARENA_V2 = "0x00000000000000000000000000000000000000e3";
process.env.PONDER_MARKET_ADDRESS = MARKET;
process.env.PONDER_ARENA_V3_STORAGE_ADDRESS = ARENA;
process.env.PONDER_ARENA_V2_STORAGE_ADDRESS = ARENA_V2;

vi.mock("ponder:schema", async () => ({ default: await import("../indexer/ponder.schema.js") }));
vi.mock("ponder:api", async () => ({ db: (await import("./helpers/ponder.js")).readDb }));

const schema = await import("../indexer/ponder.schema.js");
const { default: app } = await import("../indexer/src/api/index.js");

const ALICE = "0x00000000000000000000000000000000000000a1";
const BOB = "0x00000000000000000000000000000000000000b1";
const DEAD = "0x000000000000000000000000000000000000dead";
const ZERO = "0x0000000000000000000000000000000000000000";
const TX = `0x${"11".repeat(32)}`;
const at = (blockNumber: bigint) => ({ blockNumber, timestamp: blockNumber * 12n, txHash: TX });

async function get(path: string, status = 200) {
    const res = await app.request(path);
    expect(res.status).toBe(status);
    return res.json();
}

beforeEach(clearTables);

function burn(id: string, over: Record<string, unknown>) {
    return { id, commitId: BigInt(id.split("-")[1]), contractVersion: Number(id[0]), owner: ALICE, transferredActionPoints: 0n, ...at(100n), ...over };
}

describe("rarity snapshots", () => {
    const token = (tokenId: bigint) => ({ tokenId, rawImageData: "0x80", traitsHex: "0x00", ...at(1n) });

    function wallet20IntoZeroAndTwoIntoFive() {
        seed(schema.tokenData, [token(0n), token(5n)]);
        seed(schema.normieOwner, [{ tokenId: 0n, owner: BOB }, { tokenId: 5n, owner: ALICE }]);
        seed(schema.normieTransfer, [0n, 5n].map((tokenId, i) => (
            { id: `1-${i}`, tokenId, from: ZERO, to: tokenId === 0n ? BOB : ALICE, ...at(1n), logIndex: i }
        )));
        const walletTx = `0x${"22".repeat(32)}`;
        seed(schema.burnCommitment, [
            burn("2-0", { receiverTokenId: 0n, toWallet: true, tokenCount: 20, txHash: walletTx, revealed: true, totalActions: 500n, revealBlockNumber: 110n }),
            burn("1-0", { receiverTokenId: 5n, tokenCount: 2, revealed: true, totalActions: 30n, revealBlockNumber: 110n }),
            burn("2-1", { receiverTokenId: 5n, tokenCount: 0, txHash: `0x${"33".repeat(32)}`, revealed: true, totalActions: 40n, revealBlockNumber: 120n }),
        ]);
        // commitmentId only counts where burned_token has that column.
        seed(schema.burnedToken, [
            ...Array.from({ length: 20 }, (_, i) => ({ tokenId: BigInt(100 + i), commitmentId: "2-0", ...at(100n), txHash: walletTx })),
            { tokenId: 200n, commitmentId: "1-0", ...at(100n) },
            { tokenId: 201n, commitmentId: "1-0", ...at(100n) },
        ]);
    }

    it.each(["/rarity/snapshot", "/rarity/snapshot/block/200"])("%s counts a wallet burn for no Normie", async (path) => {
        wallet20IntoZeroAndTwoIntoFive();
        const snapshot = await get(path);
        expect(snapshot.burnCounts.direct).toEqual({ "5": 2 });
        expect(snapshot.burnCounts.recursive).toEqual({ "5": 2 });
        expect(snapshot.recursiveBurnHolders.wallets.map((w: { wallet: string }) => w.wallet)).toEqual([ALICE]);
        expect(snapshot.burnedTokenIds).toHaveLength(22);
    });

    it("a past block takes V1 rewards from the reveals and V2 pixels from the ledger alone", async () => {
        wallet20IntoZeroAndTwoIntoFive();
        const points = async (block: number) =>
            (await get(`/rarity/snapshot/block/${block}`)).tokens.map((t: { canvas: { actionPoints: string } }) => t.canvas.actionPoints);
        expect(await points(200)).toEqual(["0", "30"]);
        seed(schema.pixelLedgerEvent, [
            { id: "120-3", kind: "attached", tokenId: 5n, amount: 40n, newAttached: 70n, ...at(120n), logIndex: 3 },
        ]);
        expect(await points(119)).toEqual(["0", "30"]);
        expect(await points(200)).toEqual(["0", "70"]);
    });

    it("a past block reports the grid size and blank canvas the token had then, and leaves Pixel Count to the mint art", async () => {
        seed(schema.tokenData, [token(7n)]);
        seed(schema.pixelTransform, [
            { id: "x", tokenId: 7n, transformer: ALICE, changeCount: 3, newPixelCount: 99, transformBitmap: `0x40${"00".repeat(199)}`, gridSize: 40, ...at(20n) },
        ]);
        const sink = (kind: string, toSize: number | null, block: bigint) => (
            { id: `${block}-1`, tokenId: 7n, kind, toSize, cost: 1n, source: "wallet", by: ALICE, ...at(block) }
        );
        seed(schema.canvasSinkEvent, [sink("enlarge", 50, 30n), sink("enlarge", 70, 40n), sink("clearBase", null, 50n)]);
        const canvas = async (block: number) => (await get(`/rarity/snapshot/block/${block}`)).tokens[0].canvas;
        expect(await canvas(25)).toMatchObject({ customized: true, gridSize: 40, baseCleared: false });
        expect(await canvas(35)).toMatchObject({ gridSize: 50, baseCleared: false });
        expect(await canvas(60)).toMatchObject({ gridSize: 70, baseCleared: true });
        const [row] = (await get("/rarity/snapshot/block/60")).tokens;
        expect(row.displayPixelCount ?? null).toBeNull();
    });
});

describe("lists that page by offset", () => {
    it("every burned token of one block shows up on exactly one page", async () => {
        seed(schema.burnedToken, Array.from({ length: 60 }, (_, i) => ({ tokenId: BigInt(i), ...at(100n) })));
        const pages = [await get("/burned-tokens?limit=50"), await get("/burned-tokens?limit=50&offset=50")];
        const ids = pages.flat().map((row: { tokenId: string }) => row.tokenId);
        expect(ids).toHaveLength(60);
        expect(new Set(ids).size).toBe(60);
    });

    it.each(["/burns", `/burns/address/${ALICE}`, "/burns/receiver/5"])("%s too", async (path) => {
        seed(schema.burnCommitment, Array.from({ length: 12 }, (_, i) => burn(`1-${i}`, { receiverTokenId: 5n, tokenCount: 1 })));
        const pages = [await get(`${path}?limit=10`), await get(`${path}?limit=10&offset=10`)];
        expect(pages.flat().map((row: { commitId: string }) => row.commitId)).toEqual(
            Array.from({ length: 12 }, (_, i) => String(11 - i)),
        );
    });
});

describe("GET /transforms/:tokenId/:index", () => {
    it("takes whole version numbers only", async () => {
        seed(schema.pixelTransform, [
            { id: "20-1", tokenId: 7n, transformer: ALICE, changeCount: 3, newPixelCount: 9, ...at(20n) },
            { id: "30-1", tokenId: 7n, transformer: ALICE, changeCount: 4, newPixelCount: 9, ...at(30n) },
        ]);
        expect(await get("/transforms/7/0")).toMatchObject({ version: 0, changeCount: 3 });
        expect(await get("/transforms/7/1")).toMatchObject({ version: 1, changeCount: 4 });
        await get("/transforms/7/2", 404);
        for (const bad of ["abc", "NaN", "-1", "0.5", "1e3", "%20"]) await get(`/transforms/7/${bad}`, 400);
    });
});

describe("batch lookups", () => {
    const post = (path: string, body: unknown) =>
        app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    it("answer for every id of a wallet with more than a thousand Normies", async () => {
        const tokenIds = Array.from({ length: 1500 }, (_, i) => String(i));
        seed(schema.canvasTokenState, tokenIds.map((id) => ({ tokenId: BigInt(id), actionPoints: 1n, delegate: ZERO, delegateSetBy: ZERO, ...at(1n) })));
        const { tokens } = await (await post("/pixels/token/batch", { tokenIds })).json();
        expect(Object.keys(tokens)).toHaveLength(1500);
        const { states } = await (await post("/zombie-state/batch", { tokenIds })).json();
        expect(Object.keys(states)).toHaveLength(1500);
    });

    it("refuse a list longer than the collection instead of cutting it short", async () => {
        const tokenIds = Array.from({ length: 10_001 }, (_, i) => i);
        for (const path of ["/pixels/token/batch", "/canvas-state/batch", "/agent-binding/batch"]) {
            expect((await post(path, { tokenContract: MARKET, tokenIds })).status).toBe(400);
        }
    });
});

describe("Arena", () => {
    const normie = (tokenId: bigint, state: number, balance: bigint) => ({ tokenId, state, balance, level: balance, ...at(1n) });

    beforeEach(() => {
        seed(schema.arenaNormie, [normie(1n, 1, 40n), normie(2n, 1, 5n), normie(3n, 2, 7n), normie(4n, 3, 90n)]);
        // 2 was burned while registered, 3 is parked at the dead address, 4 was burned and cleared.
        seed(schema.normieOwner, [{ tokenId: 1n, owner: ALICE }, { tokenId: 3n, owner: DEAD }, { tokenId: 6n, owner: BOB }]);
        seed(schema.burnedToken, [{ tokenId: 2n, ...at(9n) }, { tokenId: 4n, ...at(9n) }]);
    });

    it("says which Normies are burned", async () => {
        const { normies } = await get("/arena/registered");
        expect(normies.map((n: { tokenId: string; burned: boolean }) => [n.tokenId, n.burned])).toEqual([["1", false], ["2", true], ["3", true]]);
        expect(await get("/arena/normie/1")).toMatchObject({ owner: ALICE, burned: false });
        expect(await get("/arena/normie/2")).toMatchObject({ owner: null, burned: true });
        expect(await get("/arena/normie/4")).toMatchObject({ state: "cleared", burned: true });
        // Never touched the Arena, and never minted.
        expect(await get("/arena/normie/6")).toMatchObject({ state: "unregistered", burned: false });
        expect(await get("/arena/normie/9")).toMatchObject({ owner: null, burned: false });
    });

    it("counts a Normie's Arena balance for its owner, and the contracts holding pixels for others for nobody", async () => {
        seed(schema.pixelBalance, [
            { address: ALICE, balance: 100n, updatedBlock: 3n },
            { address: BOB, balance: 120n, updatedBlock: 3n },
            { address: MARKET, balance: 11n, updatedBlock: 3n },
            { address: ARENA, balance: 5000n, updatedBlock: 3n },
            { address: ARENA_V2, balance: 1n, updatedBlock: 3n },
        ]);
        seed(schema.marketListing, [
            { listingId: 1n, seller: ALICE, pricePerPixel: 1n, amount: 11, remaining: 11, partialFill: true, expiry: 0n, status: "active", updatedBlockNumber: 3n },
        ]);
        const { holders } = await get("/pixels/holders");
        expect(holders.map((h: { address: string; balance: string }) => [h.address, h.balance])).toEqual([[ALICE, "151"], [BOB, "120"], [DEAD, "7"]]);
        expect(holders[0]).toMatchObject({ wallet: "100", listed: "11", attached: "0", arena: "40" });
        expect(await get(`/pixels/holders/${ALICE}`)).toMatchObject({ balance: "151", wallet: "100", listed: "11", arena: "40" });
        expect(await get(`/pixels/holders/${ARENA}`)).toMatchObject({ balance: "0", wallet: "0" });
        expect(await get("/pixels/supply")).toMatchObject({ wallets: 3 });
    });
});

describe("GET /market/candles", () => {
    it("the oldest candle holds every fill of its hour", async () => {
        const HOUR = 3600;
        const hour = 1_798_000_000 - (1_798_000_000 % HOUR);
        vi.useFakeTimers({ now: (hour + 50 * 60) * 1000, toFake: ["Date"] });
        const fill = (logIndex: number, timestamp: number, price: bigint) => (
            { id: `1-${logIndex}`, listingId: 1n, buyer: BOB, seller: ALICE, amount: 1, pricePerPixel: price, grossWei: price, feeWei: 0n, ...at(1n), timestamp: BigInt(timestamp), logIndex }
        );
        const oldest = hour - 2 * HOUR;
        seed(schema.marketFill, [fill(1, oldest - 60, 9n), fill(2, oldest + 600, 2n), fill(3, oldest + 55 * 60, 3n), fill(4, hour + 60, 5n)]);
        const { candles } = await get("/market/candles?interval=1h&limit=3");
        vi.useRealTimers();
        expect(candles).toHaveLength(2);
        expect(candles[0]).toMatchObject({ time: oldest, open: "2", close: "3", fills: 2, volumeWei: "5" });
        expect(candles[1]).toMatchObject({ time: hour, fills: 1 });
    });
});

describe("PUT /rarity/legendary-config", () => {
    const put = (headers: Record<string, string>, remoteAddress: string) =>
        app.request(
            "/rarity/legendary-config",
            { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ current: [], upcoming: [] }) },
            { incoming: { socket: { remoteAddress } } },
        );

    const saves = () => statements.filter((text) => text.includes("INSERT INTO")).length;

    beforeEach(() => {
        statements.length = 0;
        delete process.env.PONDER_API_SECRET;
    });

    it("takes writes from this machine when no secret is set", async () => {
        for (const local of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) expect((await put({}, local)).status).toBe(200);
        expect(saves()).toBe(3);
        for (const other of ["10.0.0.7", "::ffff:10.0.0.7", ""]) expect((await put({}, other)).status).toBe(401);
        expect(saves()).toBe(3);
    });

    it("needs the secret once one is set, wherever it comes from", async () => {
        process.env.PONDER_API_SECRET = "s3cret-for-tests";
        expect((await put({}, "127.0.0.1")).status).toBe(401);
        expect((await put({ "x-ponder-secret": "wrong" }, "127.0.0.1")).status).toBe(401);
        expect(saves()).toBe(0);
        expect((await put({ "x-ponder-secret": "s3cret-for-tests" }, "10.0.0.7")).status).toBe(200);
        expect(saves()).toBe(1);
        delete process.env.PONDER_API_SECRET;
    });
});
