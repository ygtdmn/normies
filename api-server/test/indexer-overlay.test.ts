import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The indexer has no test runner of its own: its handlers run here against an in-memory database and chain client.
type Row = Record<string, unknown>;
type Table = { name: string; key: string };
type Handler = (args: { event: unknown; context: unknown }) => Promise<void>;

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, Handler>() }));

vi.mock("ponder:registry", () => ({
    ponder: { on: (name: string, fn: Handler) => handlers.set(name, fn) },
}));
vi.mock("ponder:schema", () => {
    const table = (name: string, key: string): Table => ({ name, key });
    return {
        burnCommitment: table("burnCommitment", "id"),
        canvasSinkEvent: table("canvasSinkEvent", "id"),
        canvasTokenState: table("canvasTokenState", "tokenId"),
        delegation: table("delegation", "tokenId"),
        marketFill: table("marketFill", "id"),
        marketListing: table("marketListing", "listingId"),
        marketStats: table("marketStats", "id"),
        pixelBalance: table("pixelBalance", "address"),
        pixelLedgerEvent: table("pixelLedgerEvent", "id"),
        pixelSupply: table("pixelSupply", "id"),
        pixelTransform: table("pixelTransform", "id"),
        tokenData: table("tokenData", "tokenId"),
        zombieTokenState: table("zombieTokenState", "tokenId"),
    };
});

await import("../indexer/src/pixel-market.js");

const STORAGE = "0x00000000000000000000000000000000000000c2";
const OWNER = "0x00000000000000000000000000000000000000aa";
const TOKEN = 7n;
const POINTER_A = "0x00000000000000000000000000000000000000a1";
const POINTER_B = "0x00000000000000000000000000000000000000b1";
const TX_A = `0x${"11".repeat(32)}`;
const TX_B = `0x${"22".repeat(32)}`;

/** `bytes` bytes with the first `on` pixels set. */
function overlay(bytes: number, on: number): `0x${string}` {
    const data = new Uint8Array(bytes);
    for (let i = 0; i < on; i++) data[i >> 3] |= 0x80 >> (i & 7);
    return `0x${Buffer.from(data).toString("hex")}`;
}

let rows: Map<string, Row>;
/** Contract code by address, and the overlay the storage contract holds for the token. */
let code: Record<string, string>;
let stored: string | null;

const rowKey = (table: Table, key: unknown) => `${table.name}:${key}`;
const row = (name: string, key: unknown) => rows.get(`${name}:${key}`);

const db = {
    find: async (table: Table, key: Row) => rows.get(rowKey(table, key[table.key])) ?? null,
    insert: (table: Table) => ({
        values: (values: Row) => {
            const id = rowKey(table, values[table.key]);
            return {
                onConflictDoUpdate: async (patch: Row) => void rows.set(id, rows.has(id) ? { ...rows.get(id), ...patch } : values),
                onConflictDoNothing: async () => void (rows.has(id) || rows.set(id, values)),
            };
        },
    }),
    update: (table: Table, key: Row) => ({
        set: async (patch: Row) => {
            const id = rowKey(table, key[table.key]);
            rows.set(id, { ...rows.get(id), ...patch });
        },
    }),
};

const client = {
    getCode: vi.fn(),
    readContract: vi.fn(async () => {
        if (stored === null) throw new Error("no overlay");
        return stored;
    }),
};

function emit(name: string, args: Row, txHash: string) {
    const event = {
        args,
        block: { number: 100n, timestamp: 1_700_000_000n },
        transaction: { hash: txHash, from: OWNER },
        log: { address: STORAGE, logIndex: 1 },
    };
    return handlers.get(name)!({ event, context: { db, client } });
}

function written(pointer: string, bitmap: string, txHash = TX_A) {
    code[pointer] = `0x00${bitmap.slice(2)}`;
    return emit(
        "NormiesCanvasStorageV2:TransformedImageDataSet",
        { tokenId: TOKEN, pointer, length: BigInt(bitmap.length / 2 - 1) },
        txHash,
    );
}

const cleared = (txHash = TX_B) => emit("NormiesCanvasStorageV2:TransformCleared", { tokenId: TOKEN }, txHash);

beforeEach(() => {
    rows = new Map();
    code = {};
    stored = null;
    client.getCode.mockReset().mockImplementation(async ({ address }: { address: string }) => code[address]);
    rows.set(`tokenData:${TOKEN}`, { tokenId: TOKEN, rawImageData: overlay(200, 100) });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("TransformedImageDataSet", () => {
    it("stores the overlay, its pixel counts and its grid size", async () => {
        stored = overlay(200, 12);
        await written(POINTER_A, overlay(200, 12));
        expect(row("pixelTransform", `${TX_A}-${TOKEN}`)).toEqual({
            id: `${TX_A}-${TOKEN}`,
            tokenId: TOKEN,
            transformer: OWNER,
            changeCount: 12,
            newPixelCount: 88,
            transformBitmap: overlay(200, 12),
            gridSize: 40,
            cleared: false,
            blockNumber: 100n,
            timestamp: 1_700_000_000n,
            txHash: TX_A,
            logIndex: 1,
        });
        expect(row("canvasTokenState", TOKEN)).toMatchObject({
            customized: true,
            latestTransformBitmap: overlay(200, 12),
            lockedPixels: 12,
        });
    });

    it.each([[313, 50], [450, 60], [613, 70], [800, 80]])("a %i byte overlay is a %i grid", async (bytes, grid) => {
        stored = overlay(bytes, 9);
        await written(POINTER_A, overlay(bytes, 9));
        expect(row("pixelTransform", `${TX_A}-${TOKEN}`)).toMatchObject({
            transformBitmap: overlay(bytes, 9),
            gridSize: grid,
            changeCount: 9,
            newPixelCount: 109,
        });
    });

    it("a write keeps its overlay in the history, and a later clear wins", async () => {
        await written(POINTER_A, overlay(200, 12));
        await cleared();
        expect(row("pixelTransform", `${TX_A}-${TOKEN}`)).toMatchObject({
            transformBitmap: overlay(200, 12),
            cleared: false,
        });
        expect(row("pixelTransform", `${TX_B}-${TOKEN}-clear`)).toMatchObject({ transformBitmap: null, cleared: true });
        expect(row("canvasTokenState", TOKEN)).toMatchObject({
            customized: false,
            latestTransformBitmap: null,
            lockedPixels: 0,
        });
    });

    it("every write keeps its own overlay and grid size", async () => {
        stored = overlay(313, 20);
        await written(POINTER_A, overlay(200, 12), TX_A);
        await written(POINTER_B, overlay(313, 20), TX_B);
        expect(row("pixelTransform", `${TX_A}-${TOKEN}`)).toMatchObject({
            transformBitmap: overlay(200, 12),
            gridSize: 40,
            changeCount: 12,
        });
        expect(row("pixelTransform", `${TX_B}-${TOKEN}`)).toMatchObject({
            transformBitmap: overlay(313, 20),
            gridSize: 50,
            changeCount: 20,
        });
        expect(row("canvasTokenState", TOKEN)).toMatchObject({ latestTransformBitmap: overlay(313, 20), lockedPixels: 20 });
    });

    it("asks again when the node has no code for the overlay yet", async () => {
        vi.useFakeTimers();
        client.getCode.mockResolvedValueOnce(undefined);
        const done = written(POINTER_A, overlay(200, 12));
        await vi.runAllTimersAsync();
        await done;
        expect(client.getCode).toHaveBeenCalledTimes(2);
        expect(row("canvasTokenState", TOKEN)).toMatchObject({ latestTransformBitmap: overlay(200, 12) });
    });

    it("fails without writing anything when the overlay stays empty", async () => {
        vi.useFakeTimers();
        client.getCode.mockResolvedValue(undefined);
        const done = expect(written(POINTER_A, overlay(200, 12))).rejects.toThrow(/expected 200 bytes/);
        await vi.runAllTimersAsync();
        await done;
        expect(row("pixelTransform", `${TX_A}-${TOKEN}`)).toBeUndefined();
        expect(row("canvasTokenState", TOKEN)).toBeUndefined();
    });
});
