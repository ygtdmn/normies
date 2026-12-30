import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const POOL = "0x0000000000000000000000000000000000000006";
const SPLITTER = "0x0000000000000000000000000000000000000007";
const WETH = "0x0000000000000000000000000000000000000008";
const DIR = mkdtempSync(join(tmpdir(), "revshare-"));
mkdirSync(join(DIR, "epochs"));

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.OPENSEA_API_KEY = "";
process.env.CANVAS_V2_ADDRESS = "0x0000000000000000000000000000000000000003";
process.env.CANVAS_STORAGE_V2_ADDRESS = "0x0000000000000000000000000000000000000004";
process.env.MARKET_ADDRESS = "0x0000000000000000000000000000000000000005";
process.env.REVENUE_POOL_ADDRESS = POOL;
process.env.ROYALTY_SPLITTER_ADDRESS = SPLITTER;
process.env.REVSHARE_DIR = DIR;

const chain = vi.hoisted(() => ({ getBalance: vi.fn(), readContract: vi.fn() }));
vi.mock("../src/services/chain.js", () => ({ publicClient: chain }));

const HOLDER = "0x00000000000000000000000000000000000000aa";
const ROOT = `0x${"11".repeat(32)}`;
const leaf = { index: 0, account: HOLDER, amount: "5", proof: [] };
const file = (epochId: string, root = ROOT) => ({ epochId, root, total: "5", sampleBlocks: [], excluded: [], leaves: [leaf] });
const epoch = (epochId: string, status: string) => ({ epochId, root: ROOT, status, amount: "5", fromBlock: "1", toBlock: "2" });

/** Indexer answers by path; anything else is its 404. */
let answers: Record<string, unknown>;
let asked: string[];
let app: Hono;

beforeEach(async () => {
    answers = {};
    asked = [];
    chain.getBalance.mockReset();
    chain.readContract.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async (input: string) => {
        const { pathname } = new URL(input);
        asked.push(pathname);
        const answer = answers[pathname];
        if (answer instanceof Response) return answer.clone();
        return answer === undefined ? Response.json({ error: "not found" }, { status: 404 }) : Response.json(answer);
    });
    // Files and status are kept in the module: every test starts without any.
    vi.resetModules();
    const { revshare } = await import("../src/routes/revshare.js");
    const { errorHandler } = await import("../src/middleware/error-handler.js");
    app = new Hono().route("/revshare", revshare);
    app.onError(errorHandler);
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});
afterAll(() => rmSync(DIR, { recursive: true }));

async function get(path: string) {
    const res = await app.request(`/revshare${path}`);
    return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe("GET /revshare/status", () => {
    const balances: Record<string, bigint> = { [POOL]: 1000n, [SPLITTER]: 40n };
    const weth: Record<string, bigint> = { [POOL]: 300n, [SPLITTER]: 60n };
    const values: Record<string, unknown> = { outstanding: 400n, claimWindow: 100n, paused: false, nextEpochId: 2n, weth: WETH, cursorToBlock: 9n, poolBps: 5000 };

    it("counts WETH in the pool as available for the next epoch", async () => {
        chain.getBalance.mockImplementation(async ({ address }: { address: string }) => balances[address]);
        chain.readContract.mockImplementation(async ({ functionName, args }: { functionName: string; args?: string[] }) =>
            functionName === "balanceOf" ? weth[args![0]] : values[functionName],
        );
        answers["/revshare/sources"] = {
            fromBlock: "10",
            sources: { market: { fills: 1, volumeWei: "0", feesWei: "0", toPoolWei: "500" }, royalties: { releases: 1, toPoolWei: "300", toTeamWei: "300" } },
        };
        const { status, body } = await get("/status");
        expect(status).toBe(200);
        // 600 ETH unreserved, 300 WETH, and half of the splitter's 100.
        expect(body).toMatchObject({ balanceWei: "1000", unallocatedWei: "600", availableWei: "950" });
        expect(body.current).toMatchObject({ marketFeesWei: "500", royaltiesWei: "350", otherWei: "100" });
    });

    it("is read once for everyone who asks at the same time, and again after a failure", async () => {
        chain.getBalance.mockRejectedValue(new Error("HTTP request failed."));
        chain.readContract.mockImplementation(async ({ functionName }: { functionName: string }) => values[functionName] ?? 0n);
        expect((await Promise.all([get("/status"), get("/status")])).map((r) => r.status)).toEqual([502, 502]);
        expect(chain.getBalance).toHaveBeenCalledTimes(1);

        chain.getBalance.mockReset().mockImplementation(async ({ address }: { address: string }) => balances[address]);
        const [first, second] = await Promise.all([get("/status"), get("/status")]);
        expect([first.status, second.body]).toEqual([200, first.body]);
        await get("/status");
        // The pool's and the splitter's.
        expect(chain.getBalance).toHaveBeenCalledTimes(2);
    });

    it("answers a failed read with a fixed message", async () => {
        chain.getBalance.mockRejectedValue(new Error("HTTP request failed. details"));
        chain.readContract.mockResolvedValue(0n);
        expect(await get("/status")).toEqual({ status: 502, body: { error: "Pool status unavailable" } });
    });
});

describe("GET /revshare/epochs/:id", () => {
    it("is a 404 only for an epoch the indexer does not know", async () => {
        expect((await get("/epochs/7")).status).toBe(404);
        answers["/revshare/epochs/7"] = new Response("busy", { status: 503 });
        expect((await get("/epochs/7")).status).toBe(502);
        expect((await get("/epochs/7x")).status).toBe(400);
        expect((await get(`/epochs/${"7".repeat(10)}`)).status).toBe(400);
    });
});

describe("GET /revshare/epochs/:id/proof/:address", () => {
    const proof = (id = "1", address = HOLDER) => get(`/epochs/${id}/proof/${address}`);

    it("serves the proof of a posted epoch", async () => {
        answers["/revshare/epochs/1"] = epoch("1", "posted");
        answers["/revshare-epochs/1.json"] = file("1");
        expect(await proof()).toEqual({ status: 200, body: { epochId: "1", root: ROOT, ...leaf } });
        expect((await proof("1", POOL)).status).toBe(404);
    });

    it("has none while the epoch cannot be claimed", async () => {
        answers["/revshare-epochs/1.json"] = file("1");
        expect((await proof()).status).toBe(404);
        for (const status of ["cancelled", "swept"]) {
            answers["/revshare/epochs/1"] = epoch("1", status);
            expect((await proof()).status, status).toBe(404);
        }
    });

    it("has none from a file with another root than the posted one", async () => {
        answers["/revshare/epochs/1"] = epoch("1", "posted");
        answers["/revshare-epochs/1.json"] = file("1", `0x${"22".repeat(32)}`);
        expect((await proof()).status).toBe(404);
    });

    it("is an error when the indexer cannot answer", async () => {
        answers["/revshare/epochs/1"] = new Response("busy", { status: 503 });
        expect((await proof()).status).toBe(502);
    });
});

describe("epoch files", () => {
    it("remembers the last 500 answers and no more", async () => {
        const fetches = async (id: number) => {
            asked = [];
            expect((await get(`/files/${id}.json`)).status).toBe(404);
            return asked.length;
        };
        for (let id = 1; id <= 501; id++) expect(await fetches(id)).toBe(1);
        expect(await fetches(501)).toBe(0);
        expect(await fetches(2)).toBe(0);
        expect(await fetches(1)).toBe(1);
        expect(await fetches(Number("9".repeat(10)))).toBe(0);
    });

    it("a local file has to be an epoch file of that id", async () => {
        writeFileSync(join(DIR, "epochs", "21.json"), JSON.stringify(file("21")));
        writeFileSync(join(DIR, "epochs", "22.json"), JSON.stringify({ epochId: "22" }));
        expect(await get("/files/21.json")).toEqual({ status: 200, body: file("21") });
        expect((await get("/files/22.json")).status).toBe(404);
    });

    it("a local file is read again only when it has changed", async () => {
        const { loadEpochFile } = await import("../src/services/revshare-data.js");
        const path = join(DIR, "epochs", "23.json");
        expect(await loadEpochFile("23")).toBeNull();
        writeFileSync(path, JSON.stringify(file("23")));
        // A whole second, so that the next file can get exactly the same time.
        utimesSync(path, 1_700_000_000, 1_700_000_000);
        const first = await loadEpochFile("23");
        expect(first).toEqual(file("23"));
        expect(await loadEpochFile("23")).toBe(first);

        // The job puts a new file in the old one's place, here of the same size and time.
        const other = `0x${"22".repeat(32)}`;
        writeFileSync(`${path}.tmp`, JSON.stringify(file("23", other)));
        renameSync(`${path}.tmp`, path);
        utimesSync(path, 1_700_000_000, 1_700_000_000);
        expect((await loadEpochFile("23"))?.root).toBe(other);

        // Half a file is not one; the whole one is found as soon as it is there.
        writeFileSync(path, JSON.stringify(file("23")).slice(0, 50));
        expect(await loadEpochFile("23")).toBeNull();
        writeFileSync(path, JSON.stringify(file("23")));
        expect((await loadEpochFile("23"))?.root).toBe(ROOT);
        rmSync(path);
        expect(await loadEpochFile("23")).toBeNull();
    });
});
