import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.RPC_URL = "http://rpc.test";
process.env.PONDER_API_URL = "http://ponder.test";
const PERSONA = "0x00000000000000000000000000000000000000Aa";

const readContract = vi.fn();
const history = vi.fn(async (): Promise<unknown[]> => []);
// As the indexer answers: the record of a burned token, a 404 for any other.
const notBurned = new Error("Ponder API 404");
const burnedToken = vi.fn(async (): Promise<unknown> => Promise.reject(notBurned));
const attributes = {
    Type: "Human", Gender: "Female", Age: "Young", "Hair Style": "Bob", "Facial Feature": "Freckles",
    Eyes: "Classic Shades", Expression: "Slight Smile", Accessory: "No Accessories",
};

vi.mock("../src/services/chain.js", () => ({ publicClient: { readContract } }));
vi.mock("../src/services/ponder-data.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/services/ponder-data.js")>()),
    getTransformHistory: history,
    getBurnedToken: burnedToken,
}));
vi.mock("../src/services/token-data.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/services/token-data.js")>()),
    getDecodedTraits: vi.fn(async () => attributes),
}));
vi.mock("../src/services/canvas-data.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../src/services/canvas-data.js")>()),
    getCanvasInfo: vi.fn(async () => ({ customized: false, level: 1, actionPoints: 0, delegate: null })),
}));

const { COUNT_FALLBACK } = await import("../src/lib/persona-abi.js");
const { generatePersona } = await import("../src/lib/persona.js");

/** persona-live with a fresh config, as the process would load it with these env values. */
async function load(source: string, address: string | null = PERSONA) {
    vi.resetModules();
    process.env.PERSONA_SOURCE = source;
    if (address) process.env.PERSONA_ADDRESS = address;
    else delete process.env.PERSONA_ADDRESS;
    return import("../src/services/persona-live.js");
}

const local = () =>
    generatePersona(
        7n,
        { attributes },
        { customized: false, level: 1, actionPoints: 0, transformationCount: 0 },
        null,
        [],
    );

const indexed = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
        id: `${i}`, tokenId: "7", transformer: "0x1", changeCount: 1, newPixelCount: 1, transformBitmap: null,
        gridSize: 40, cleared: false, blockNumber: `${100 + i}`, timestamp: "1", txHash: "0xaa",
    }));

beforeEach(() => {
    readContract.mockReset();
    history.mockReset();
    history.mockResolvedValue([]);
    burnedToken.mockReset();
    burnedToken.mockRejectedValue(notBurned);
});

afterEach(() => {
    delete process.env.PERSONA_SOURCE;
    delete process.env.PERSONA_ADDRESS;
    vi.restoreAllMocks();
});

describe("PERSONA_SOURCE=chain", () => {
    it("serves the chain's persona and passes the fallback count for an empty history", async () => {
        const chain = { ...local(), tagline: "set by the team" };
        readContract.mockResolvedValue(JSON.stringify(chain));
        const { buildLivePersona } = await load("chain");

        const persona = await buildLivePersona(7);

        expect(JSON.stringify(persona)).toBe(JSON.stringify(chain));
        expect(readContract).toHaveBeenCalledWith(
            expect.objectContaining({ address: PERSONA, functionName: "personaJSON", args: [7n, COUNT_FALLBACK] }),
        );
    });

    it("passes the indexed transform count when there is history", async () => {
        history.mockResolvedValue(indexed(3));
        readContract.mockResolvedValue(JSON.stringify(local()));
        const { buildLivePersona } = await load("chain");

        await buildLivePersona(7);

        expect(readContract.mock.calls[0][0].args).toEqual([7n, 3n]);
    });

    it("falls back to the local generator when the RPC call fails", async () => {
        readContract.mockRejectedValue(new Error("rpc down"));
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { buildLivePersona, personaSourceStats } = await load("chain");

        const persona = await buildLivePersona(7);

        expect(JSON.stringify(persona)).toBe(JSON.stringify(local()));
        expect(personaSourceStats().chainErrors).toBe(1);
    });

    it("reads identityOf once per token and keeps it", async () => {
        readContract.mockResolvedValue(["Chain Name", "Chain Type"]);
        const { buildAgentIdentity } = await load("chain");

        const first = await buildAgentIdentity(7);
        const second = await buildAgentIdentity(7);

        expect(first).toEqual({ tokenId: 7, name: "Chain Name", type: "Chain Type", traits: attributes });
        expect(second).toEqual(first);
        expect(readContract).toHaveBeenCalledTimes(1);
    });
});

describe("PERSONA_SOURCE=shadow", () => {
    it("serves local and counts a byte-for-byte match", async () => {
        readContract.mockResolvedValue(JSON.stringify(local()));
        const { buildLivePersona, personaSourceStats } = await load("shadow");

        const persona = await buildLivePersona(7);
        await vi.waitFor(() => expect(personaSourceStats().compared).toBe(1));

        expect(JSON.stringify(persona)).toBe(JSON.stringify(local()));
        expect(personaSourceStats()).toMatchObject({ source: "shadow", matched: 1, mismatched: 0 });
    });

    it("logs where the chain differs, still serving local", async () => {
        readContract.mockResolvedValue(JSON.stringify({ ...local(), greeting: "different" }));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { buildLivePersona, personaSourceStats } = await load("shadow");

        const persona = await buildLivePersona(7);
        await vi.waitFor(() => expect(personaSourceStats().mismatched).toBe(1));

        expect(JSON.stringify(persona)).toBe(JSON.stringify(local()));
        expect(warn.mock.calls[0][0]).toMatch(/shadow mismatch #7 at byte \d+/);
    });

    it("counts a burned token's difference apart, without a warning", async () => {
        readContract.mockResolvedValue(JSON.stringify({ ...local(), tagline: "Level 1 consciousness" }));
        burnedToken.mockResolvedValue({ tokenId: "7", commitment: null });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const { buildLivePersona, personaSourceStats } = await load("shadow");

        await buildLivePersona(7);
        await vi.waitFor(() => expect(personaSourceStats().burnedDiffers).toBe(1));

        expect(personaSourceStats().mismatched).toBe(0);
        expect(warn).not.toHaveBeenCalled();
    });
});

describe("PERSONA_SOURCE without an address", () => {
    it("acts as local and never calls the chain", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const { buildLivePersona, buildAgentIdentity, personaSourceStats } = await load("chain", null);

        expect(JSON.stringify(await buildLivePersona(7))).toBe(JSON.stringify(local()));
        expect((await buildAgentIdentity(7)).name).toBe(local().name);
        expect(personaSourceStats().source).toBe("local");
        expect(readContract).not.toHaveBeenCalled();
    });
});
