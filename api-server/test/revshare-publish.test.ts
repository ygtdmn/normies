import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EpochFile } from "../src/revshare/build.js";
import { REVSHARE_CONFIG, configHash } from "../src/revshare/config.js";
import { confirmPublished, epochUrl } from "../src/revshare/publish.js";

const epoch = (root: string) => ({
    epochId: "3", fromBlock: "1001", toBlock: "2000", amount: "1000", total: "990", root, configHash: configHash(REVSHARE_CONFIG), config: REVSHARE_CONFIG,
    chainId: 1, addresses: {}, excluded: [], sampleBlocks: ["1200"], leaves: [],
}) as unknown as EpochFile;
const older = epoch(`0x${"1".repeat(64)}`);
const wanted = epoch(`0x${"2".repeat(64)}`);

beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** Serves the older file for `ms`, then the wanted one. */
function serveOlderFor(ms: number) {
    const start = Date.now();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(Date.now() - start < ms ? older : wanted)));
}

it("waits for the ten minutes an older file of the same epoch can stay public", async () => {
    serveOlderFor(10 * 60_000);
    const confirmed = confirmPublished(wanted);
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(await confirmed).toBe(epochUrl(3n));
});

it("gives up on a URL that never serves the epoch", async () => {
    serveOlderFor(Infinity);
    const confirmed = expect(confirmPublished(wanted)).rejects.toThrow("does not serve epoch 3");
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    await confirmed;
});
