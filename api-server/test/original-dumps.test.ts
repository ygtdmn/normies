import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";

const decoded = vi.hoisted(() => vi.fn());
vi.mock("../src/lib/traits.js", async (original) => {
    const traits = await original<typeof import("../src/lib/traits.js")>();
    return { ...traits, decodeTraits: decoded.mockImplementation(traits.decodeTraits) };
});

const HOUR = 3_600_000;
const row = (tokenId: string) => ({
    tokenId,
    rawImageData: `0xf1${"00".repeat(199)}`,
    traitsHex: "0x0001020304050607",
    blockNumber: "100",
    timestamp: "1700000000",
    txHash: `0x${"11".repeat(32)}`,
});

let rows: ReturnType<typeof row>[];
let app: Hono;

beforeEach(async () => {
    rows = [row("1"), row("2")];
    decoded.mockClear();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubGlobal("fetch", async () => Response.json({ tokens: rows }));
    // The rows and the dumps live in the modules: every test starts without any.
    vi.resetModules();
    const { normie } = await import("../src/routes/normie.js");
    app = new Hono().route("/normie", normie);
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

const get = (path: string, headers: Record<string, string> = {}) => app.request(`/normie/all/original${path}`, { headers });

describe("GET /normie/all/original*", () => {
    it("has every token, with the fields of its path", async () => {
        const { blockNumber, timestamp, txHash, traitsHex, rawImageData } = row("1");
        const { decodeTraits } = await import("../src/lib/traits.js");
        const traits = decodeTraits(traitsHex as `0x${string}`);
        const mint = { blockNumber, timestamp, txHash };
        const bitmap = { rawImageData, pixelCount: 5, ...mint };
        const fields: Record<string, object> = {
            "": { ...bitmap, traits },
            "/data": { ...bitmap, traits },
            "/traits": { traits, ...mint },
            "/traits/binary": { traitsHex, ...mint },
            "/pixels": bitmap,
            "/canvas": bitmap,
        };
        for (const [path, expected] of Object.entries(fields)) {
            const res = await get(path);
            expect(res.headers.get("Content-Type"), path).toBe("application/json");
            const tokens = [{ tokenId: "1", ...expected }, { tokenId: "2", ...expected }];
            expect(await res.json(), path).toEqual({ count: 2, tokens });
        }
    });

    it("is made once for as long as the rows are kept", async () => {
        const first = await (await get("/data")).text();
        expect(await (await get("/data")).text()).toBe(first);
        expect(await (await get("")).text()).toBe(first);
        expect(decoded).toHaveBeenCalledTimes(rows.length);

        rows = [...rows, row("3")];
        vi.setSystemTime(Date.now() + HOUR);
        expect(((await (await get("/data")).json()) as { count: number }).count).toBe(3);
    });

    it("is a 304 for who has it already, until it changes", async () => {
        const etag = (await get("/data")).headers.get("ETag")!;
        for (const tag of [etag, `W/${etag}`, `"other", W/${etag}`]) {
            const res = await get("/data", { "If-None-Match": tag });
            expect([res.status, res.headers.get("ETag"), await res.text()]).toEqual([304, etag, ""]);
        }
        expect((await get("/traits", { "If-None-Match": etag })).status).toBe(200);

        // Read again and still the same: the tag stays.
        vi.setSystemTime(Date.now() + HOUR);
        rows = [...rows];
        expect((await get("/data", { "If-None-Match": etag })).status).toBe(304);
        vi.setSystemTime(Date.now() + HOUR);
        rows = [...rows, row("3")];
        expect((await get("/data", { "If-None-Match": etag })).status).toBe(200);
    });
});
