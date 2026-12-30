import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearTables, readTable, seed, writeDb } from "./helpers/ponder.js";

// Events go through the indexer's real handlers and are read back through its real API.
type Handler = (args: { event: unknown; context: unknown }) => Promise<void>;

const ZERO = "0x0000000000000000000000000000000000000000";
const ALICE = "0x00000000000000000000000000000000000000a1";
const BOB = "0x00000000000000000000000000000000000000b1";
const STORAGE_V2 = "0x00000000000000000000000000000000000000c2";
const ARENA_V2 = "0x00000000000000000000000000000000000000e3";
process.env.PONDER_CANVAS_STORAGE_V2_ADDRESS = STORAGE_V2;
process.env.PONDER_ARENA_V3_STORAGE_ADDRESS = "0x00000000000000000000000000000000000000e2";
process.env.PONDER_ARENA_V2_STORAGE_ADDRESS = ARENA_V2;

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }));
vi.mock("ponder:registry", () => ({
    ponder: { on: (name: string, handler: Handler) => handlers.set(name, handler) },
}));
vi.mock("ponder:schema", async () => {
    const tables = await import("../indexer/ponder.schema.js");
    return { ...tables, default: tables };
});
vi.mock("ponder:api", async () => ({ db: (await import("./helpers/ponder.js")).readDb }));

const schema = await import("../indexer/ponder.schema.js");
await import("../indexer/src/index.js");
await import("../indexer/src/pixel-market.js");
await import("../indexer/src/arena.js");
const { default: app } = await import("../indexer/src/api/index.js");

const tx = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
/** What the contracts answer, by function name. */
let views: Record<string, unknown>;

async function emit(name: string, args: Record<string, unknown>, at: { block?: bigint; log: number; tx?: number; from?: string }) {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`no handler for ${name}`);
    await handler({
        event: {
            args,
            block: { number: at.block ?? 100n, timestamp: (at.block ?? 100n) * 12n },
            transaction: { hash: tx(at.tx ?? 1), from: at.from ?? ALICE },
            log: { address: STORAGE_V2, logIndex: at.log },
        },
        context: {
            db: writeDb,
            client: {
                readContract: async ({ functionName }: { functionName: string }) => {
                    if (!(functionName in views)) throw new Error(`${functionName} reverted`);
                    return views[functionName];
                },
                getCode: async ({ address }: { address: string }) => views[address],
            },
        },
    });
}

async function get(path: string) {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    return res.json();
}

const mint = (tokenId: bigint) => seed(schema.tokenData, [
    { tokenId, rawImageData: `0x${"00".repeat(200)}`, traitsHex: "0x00", blockNumber: 1n, timestamp: 12n, txHash: tx(9) },
]);
const canvas = (tokenId: bigint) => readTable(schema.canvasTokenState).find((row) => row.tokenId === tokenId);

beforeEach(() => {
    clearTables();
    views = {};
});

describe("burns", () => {
    const burn = (tokenId: bigint, log: number, n = 1) => emit("Normies:Transfer", { from: ALICE, to: ZERO, tokenId }, { log, tx: n });
    const commitV2 = (commitId: bigint, receiverTokenId: bigint, tokenCount: bigint, log: number, toWallet = false) =>
        emit("NormiesCanvasV2:BurnCommitted", { commitId, owner: ALICE, receiverTokenId, tokenCount, transferredActionPoints: 0n, toWallet }, { log });

    it("each commitment of one transaction gets the Normies it burned", async () => {
        for (const id of [10n, 20n]) {
            mint(id);
            await emit("Normies:Transfer", { from: ZERO, to: ALICE, tokenId: id }, { log: 1, tx: 9, block: 1n });
        }
        // Token ids deliberately out of order: only the log order says which commitment burned what.
        await burn(33n, 1);
        await burn(31n, 2);
        await commitV2(0n, 10n, 2n, 3);
        await burn(32n, 4);
        await burn(30n, 5);
        await burn(35n, 6);
        await commitV2(1n, 20n, 3n, 7);
        // Burned on its own, in the same transaction.
        await burn(40n, 8);

        const burned = async (id: string) => (await get(`/burns/${id}?version=2`)).burnedTokens.map((t: { tokenId: string }) => t.tokenId);
        expect(await burned("0")).toEqual(["31", "33"]);
        expect(await burned("1")).toEqual(["30", "32", "35"]);
        expect((await get("/burned-tokens/35")).commitment).toMatchObject({ id: "2-1" });
        expect((await get("/burned-tokens/33")).commitment).toMatchObject({ id: "2-0" });
        expect((await get("/burned-tokens/40")).commitment).toBeNull();
        for (const path of ["/rarity/snapshot", "/rarity/snapshot/block/100"]) {
            expect((await get(path)).burnCounts).toEqual({ direct: { "10": 2, "20": 3 }, recursive: { "10": 2, "20": 3 } });
        }
    });

    it("the original canvas's commitments are linked the same way", async () => {
        await burn(50n, 1);
        await emit("NormiesCanvas:BurnCommitted", { commitId: 7n, owner: ALICE, receiverTokenId: 3n, tokenCount: 1n, transferredActionPoints: 0n }, { log: 2 });
        expect((await get("/burned-tokens/50")).commitment).toMatchObject({ id: "1-7" });
    });

    it("pixels on the ledger stay with a Normie burned without the canvas, as they do on-chain", async () => {
        await emit("NormiesCanvasStorageV2:AttachedChanged", { tokenId: 60n, delta: 300n, newAttached: 300n, reason: 0 }, { log: 1 });
        await emit("NormiesCanvasStorageV2:TokenMigrated", { tokenId: 60n }, { log: 2 });
        await burn(60n, 3, 2);
        expect(canvas(60n)).toMatchObject({ actionPoints: 300n, migrated: true, gridSize: 40, lockedPixels: 0 });
        expect(readTable(schema.pixelSupply)[0]).toMatchObject({ totalAttached: 300n });

        // Before the ledger a burn cleared the action points without an event of its own.
        seed(schema.canvasTokenState, [{ tokenId: 61n, actionPoints: 45n, delegate: ZERO, delegateSetBy: ZERO, blockNumber: 1n, timestamp: 1n, txHash: tx(9) }]);
        await burn(61n, 4, 2);
        expect(canvas(61n)).toMatchObject({ actionPoints: 0n });
    });
});

describe("delegations of the original canvas", () => {
    const set = (delegate: string, block: bigint) => emit("NormiesCanvas:DelegateSet", { tokenId: 5n, delegate }, { log: 1, block });
    const revoke = (block: bigint) => emit("NormiesCanvas:DelegateRevoked", { tokenId: 5n, previousDelegate: BOB }, { log: 1, block });

    it("count up to the snapshot the V2 canvas took them over at", async () => {
        views.delegationSnapshotBlock = 200n;
        await set(ALICE, 199n);
        await set(BOB, 200n);
        expect(canvas(5n)).toMatchObject({ delegate: BOB });
        await revoke(201n);
        await set(ALICE, 202n);
        expect(canvas(5n)).toMatchObject({ delegate: BOB });
        expect(readTable(schema.delegation)).toEqual([{ tokenId: 5n, delegate: BOB }]);
    });

    it("all count while there is no snapshot", async () => {
        views.delegationSnapshotBlock = 0n;
        await set(BOB, 300n);
        await revoke(301n);
        expect(canvas(5n)).toMatchObject({ delegate: ZERO });
        expect(readTable(schema.delegation)).toEqual([]);
    });
});

describe("versions of one block", () => {
    const POINTER = "0x00000000000000000000000000000000000000f1";
    const bitmap = (first: string) => `0x${first}${"00".repeat(199)}`;
    const write = async (first: string, log: number, n: number) => {
        views[POINTER] = `0x00${bitmap(first).slice(2)}`;
        await emit("NormiesCanvasStorageV2:TransformedImageDataSet", { tokenId: 7n, pointer: POINTER, length: 200n }, { log, tx: n });
    };

    it("are numbered in the order they happened, whatever the transactions are called", async () => {
        await write("01", 9, 0xff);
        await write("02", 10, 0x02);
        const changes = async (path: string) => (await get(path)).map((v: { transformBitmap: string }) => v.transformBitmap.slice(0, 4));
        expect(await changes("/transforms/7?bitmap=true")).toEqual(["0x01", "0x02"]);
        expect(await changes("/transforms/7?bitmap=true&sort=desc")).toEqual(["0x02", "0x01"]);
        expect(await get("/transforms/7/0")).toMatchObject({ transformBitmap: bitmap("01"), logIndex: 9 });
        expect(await get("/transforms/7/1")).toMatchObject({ transformBitmap: bitmap("02"), logIndex: 10 });
        expect(await get("/transforms/7/latest")).toMatchObject({ transformBitmap: bitmap("02") });
        for (const [sort, hashes] of [["asc", [tx(0xff), tx(2)]], ["desc", [tx(2), tx(0xff)]]] as const) {
            expect((await get(`/transforms?sort=${sort}`)).events.map((e: { txHash: string }) => e.txHash)).toEqual(hashes);
        }
    });

    it("an edit and then a clear leave the canvas clear at that block", async () => {
        mint(7n);
        await write("01", 1, 1);
        await emit("NormiesCanvasStorageV2:TransformCleared", { tokenId: 7n }, { log: 4, tx: 2 });
        expect((await get("/transforms/7/latest")).cleared).toBe(true);
        const [token] = (await get("/rarity/snapshot/block/100")).tokens;
        expect(token.canvas).toMatchObject({ customized: false, latestTransformBitmap: null });
    });

    it("the canvas's own event keeps the place of the storage write", async () => {
        await write("03", 3, 1);
        await emit("NormiesCanvasV2:PixelsTransformed", { transformer: BOB, tokenId: 7n, changeCount: 2n, newPixelCount: 2n }, { log: 5 });
        expect(readTable(schema.pixelTransform)).toMatchObject([{ transformer: BOB, logIndex: 3 }]);
    });
});

describe("market fees", () => {
    it("the pool's part of a fill keeps the share it was paid at", async () => {
        const fill = (log: number, block: bigint, feeWei: bigint) => emit(
            "NormiesPixelMarket:ListingFilled",
            { listingId: 1n, buyer: BOB, seller: ALICE, amount: 1n, remaining: 8n, grossWei: feeWei * 10n, feeWei },
            { log, block },
        );
        await emit("NormiesPixelMarket:ListingCreated", { listingId: 1n, seller: ALICE, pricePerPixel: 1n, amount: 10n, partialFill: true, expiry: 0n }, { log: 1 });
        await fill(2, 110n, 101n);
        await emit("NormiesPixelMarket:FeeConfigSet", { feeBps: 1000, revenueShareBps: 7000 }, { log: 3, block: 120n });
        await fill(4, 130n, 101n);
        seed(schema.revshareEpoch, [{ epochId: 1n, fromBlock: 100n, toBlock: 119n, amount: 50n, status: "posted" }]);

        // Floored per fill, as the contract does: 50.5 and 70.7.
        const { epochs: [epoch] } = await get("/revshare/epochs");
        expect(epoch.sources.market).toEqual({ fills: 1, volumeWei: "1010", feesWei: "101", toPoolWei: "50" });
        expect((await get("/revshare/epochs/1")).sources.market.toPoolWei).toBe("50");
        expect((await get("/revshare/sources?fromBlock=100")).sources.market).toMatchObject({ feesWei: "202", toPoolWei: "120" });
    });
});

describe("Arena sponsorships", () => {
    const TOO_LARGE = 1_798_500_000_000n;
    const events = () => readTable(schema.arenaEvent).map(({ kind, source, round, amount }) => [kind, source, round, amount]);

    it("a round number no round can have keeps its pixels in the totals only", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        await emit("NormiesArenaStorage:Sponsored", { round: 2_147_483_647n, from: ALICE, amount: 5n }, { log: 1 });
        await emit("NormiesArenaStorage:Sponsored", { round: TOO_LARGE, from: ALICE, amount: 40n }, { log: 2 });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(readTable(schema.arenaRound)).toMatchObject([{ round: 2_147_483_647, sponsorship: 5n }]);
        expect(readTable(schema.arenaStats)[0]).toMatchObject({ totalPooled: 45n, pixelsSponsored: 45n });

        await emit("NormiesArenaStorage:SponsorshipReleased", { round: TOO_LARGE, to: ALICE, amount: 40n }, { log: 3 });
        await emit("NormiesArenaStorageV2:Sponsored", { round: TOO_LARGE, from: ALICE, amount: 1n }, { log: 4 });
        warn.mockRestore();
        expect(readTable(schema.arenaRound)).toHaveLength(1);
        expect(readTable(schema.arenaStats)[0]).toMatchObject({ totalPooled: 5n });
        expect(events()).toEqual([
            ["sponsor", "v3", 2_147_483_647, 5n],
            ["sponsor", "v3", null, 40n],
            ["sponsorship-released", "v3", null, 40n],
            ["sponsor", "v2", null, 1n],
        ]);
    });
});

describe("ponder.config.ts", () => {
    it("an optional start block left empty is the default one", async () => {
        const address = "0x00000000000000000000000000000000000000d1";
        const required = ["NORMIES", "MINTER_V2", "CANVAS", "ADAPTER", "ZOMBIE", "ZOMBIE_STORAGE", "LEGENDARY_CANVAS", "CANVAS_V2", "MARKET", "REVENUE_POOL", "ROYALTY_SPLITTER"];
        for (const name of required) vi.stubEnv(`PONDER_${name}_ADDRESS`, address);
        vi.stubEnv("PONDER_RPC_URL", "http://127.0.0.1:1");
        vi.stubEnv("PONDER_CHAIN_ID", "1");
        vi.stubEnv("PONDER_START_BLOCK", "24600000");
        for (const name of ["MINTER", "CANVAS", "ADAPTER", "ZOMBIE_STORAGE", "LEGENDARY_CANVAS", "ARENA_V3", "ARENA_V2"]) {
            vi.stubEnv(`PONDER_${name}_START_BLOCK`, "");
        }
        vi.stubEnv("PONDER_PIXEL_MARKET_START_BLOCK", " ");
        vi.stubEnv("PONDER_ZOMBIE_START_BLOCK", "25000000");
        const { default: config } = await import("../indexer/ponder.config.js");
        const { contracts } = config as unknown as { contracts: Record<string, { startBlock: number }> };
        vi.unstubAllEnvs();

        const own = ["NormiesZombie", "NormiesZombieStorage"];
        for (const [name, { startBlock }] of Object.entries(contracts)) {
            expect([name, startBlock]).toEqual([name, own.includes(name) ? 25_000_000 : 24_600_000]);
        }
    });
});
