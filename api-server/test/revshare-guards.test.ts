import { describe, expect, it } from "vitest";
import type { EpochFile } from "../src/revshare/build.js";
import { REVSHARE_CONFIG, configHash, isRulesHash, rulesDifferences } from "../src/revshare/config.js";
import {
    endAtOrAfter,
    epochEndBlock,
    epochMismatches,
    fileProblems,
    postedMismatches,
    prePostProblems,
    requireIndependentVerifier,
    type PoolState,
} from "../src/revshare/guards.js";
import { buildTree } from "../src/revshare/merkle.js";

const ROOT = "0x1111111111111111111111111111111111111111111111111111111111111111";

const epoch = (over: Partial<EpochFile> = {}): EpochFile => ({
    epochId: "3",
    fromBlock: "1001",
    toBlock: "2000",
    amount: "1000",
    total: "990",
    root: ROOT,
    configHash: configHash(REVSHARE_CONFIG),
    config: REVSHARE_CONFIG,
    chainId: 1,
    addresses: {},
    excluded: [],
    sampleBlocks: ["1200", "1500", "1900"],
    leaves: [],
    ...over,
});

const pool = (over: Partial<PoolState> = {}): PoolState => ({
    nextEpochId: 3n,
    cursorToBlock: 1000n,
    unallocated: 1000n,
    paused: false,
    unopened: null,
    claimWindow: 365n * 86_400n,
    ...over,
});

describe("requireIndependentVerifier", () => {
    it("refuses to post without a second RPC", () => {
        expect(() => requireIndependentVerifier("https://a.example/v2/k", undefined)).toThrow(/RPC_URL_VERIFY is not set/);
        expect(() => requireIndependentVerifier("https://a.example/v2/k", "")).toThrow(/RPC_URL_VERIFY is not set/);
    });

    it("refuses the same endpoint twice, ignoring case and a trailing slash", () => {
        expect(() => requireIndependentVerifier("https://A.example/v2/k", "https://a.example/v2/k/")).toThrow(/same endpoint/);
    });

    it("accepts an independent provider", () => {
        expect(requireIndependentVerifier("https://a.example/v2/k", "https://b.example/k")).toBe("https://b.example/k");
    });
});

describe("epochMismatches", () => {
    it("passes two identical builds", () => {
        expect(epochMismatches(epoch(), epoch())).toEqual([]);
    });

    it("catches a different amount even when the root agrees", () => {
        expect(epochMismatches(epoch(), epoch({ amount: "999" }))).toEqual(["amount: 1000 vs 999"]);
    });

    it("catches a different root, total, sample set and config", () => {
        const other = epoch({
            root: "0x2222222222222222222222222222222222222222222222222222222222222222",
            total: "989",
            sampleBlocks: ["1200", "1500", "1901"],
            configHash: "0x3333333333333333333333333333333333333333333333333333333333333333",
        });
        const fields = epochMismatches(epoch(), other).map((m) => m.split(":")[0]);
        expect(fields).toEqual(["total", "configHash", "sampleBlocks", "root"]);
    });
});

describe("an epoch's leaves", () => {
    const payouts = [1n, 2n, 3n].map((amount) => ({ account: `0x${amount.toString().repeat(40)}` as `0x${string}`, amount: amount * 100n }));
    const file = epoch({ total: "600", ...buildTree(3n, payouts) });
    const changed = (at: number, over: Partial<(typeof file.leaves)[number]>) =>
        ({ ...file, leaves: file.leaves.map((leaf, i) => (i === at ? { ...leaf, ...over } : leaf)) });

    it("are compared one by one with a rebuild", () => {
        expect(epochMismatches(file, structuredClone(file))).toEqual([]);
        expect(epochMismatches(changed(1, { amount: "201" }), file)).toEqual([
            `leaf 1: 1 ${payouts[1].account} 201 vs 1 ${payouts[1].account} 200`,
        ]);
        expect(epochMismatches(changed(2, { proof: [] }), file)).toEqual(["leaf 2: the proofs differ"]);
        expect(epochMismatches({ ...file, leaves: file.leaves.slice(1) }, file)).toEqual(["leaves: 2 vs 3"]);
    });

    it("have to give the file's own root and total", () => {
        expect(fileProblems(file)).toEqual([]);
        expect(fileProblems(changed(0, { proof: [] }))).toEqual(["leaf 0: the proofs differ"]);
        const fields = fileProblems(changed(0, { amount: "1" })).map((m) => m.split(":")[0]);
        expect(fields.slice(0, 2)).toEqual(["total", "root"]);
    });
});

describe("the rules an epoch was scored with", () => {
    // When this fails because the rules changed: add the hash below to PAST_RULES in config.ts, with the newest epoch
    // posted under it, and put the new one here.
    it("are the ones in config.ts", () => {
        expect(configHash()).toBe("0x4c464f738cc29b350dbb4f99d2737be7e1e6ad778c433d48b996d26a77e622f3");
        expect(isRulesHash(configHash(), 1n)).toBe(true);
        expect(isRulesHash(configHash(), 99n)).toBe(true);
        expect(rulesDifferences(structuredClone(REVSHARE_CONFIG))).toEqual([]);
    });

    it("may be earlier ones up to the last epoch that used them", () => {
        const { arenaStorage: _, ...v4 } = { ...REVSHARE_CONFIG, version: 4 };
        expect(isRulesHash(configHash(v4), 1n)).toBe(true);
        expect(isRulesHash(configHash(v4), 2n)).toBe(false);
    });

    it("are nothing else, and the difference is named", () => {
        const other = { ...REVSHARE_CONFIG, excluded: ["0xabc"], extra: 1 };
        expect(isRulesHash(configHash(other), 1n)).toBe(false);
        expect(rulesDifferences(other)).toEqual([
            `excluded: file ["0xabc"], rules ${JSON.stringify(REVSHARE_CONFIG.excluded)}`,
            "extra: file 1, rules undefined",
        ]);
    });
});

describe("prePostProblems", () => {
    it("refuses while the previous epoch has not opened, so a cancel can never strand an older range", () => {
        const problems = prePostProblems(epoch(), pool({ unopened: { id: 2n, claimableAt: 1_790_000_000n } }));
        expect(problems).toHaveLength(1);
        expect(problems[0]).toMatch(/epoch 2 has not opened for claims yet \(opens 2026-09-21T/);
    });

    it("passes an epoch that fits the pool exactly", () => {
        expect(prePostProblems(epoch(), pool())).toEqual([]);
    });

    it("refuses an epoch id the pool has moved past (every leaf would be unclaimable)", () => {
        expect(prePostProblems(epoch(), pool({ nextEpochId: 4n }))).toEqual([
            "epoch id 3 is not the pool's next id 4; every leaf would be unclaimable",
        ]);
    });

    it("refuses a gap or overlap with the last posted range", () => {
        expect(prePostProblems(epoch(), pool({ cursorToBlock: 1500n }))[0]).toMatch(/last posted epoch ended at 1500/);
    });

    it("lets the first epoch start anywhere", () => {
        expect(prePostProblems(epoch({ epochId: "1" }), pool({ nextEpochId: 1n, cursorToBlock: 0n }))).toEqual([]);
    });

    it("refuses when the unreserved ETH has gone down since the build", () => {
        expect(prePostProblems(epoch(), pool({ unallocated: 989n }))[0]).toMatch(/pays 990 wei but the pool has only 989/);
    });

    it("refuses a claim window outside 30 days to 2 years, which the epoch would keep for good", () => {
        const days = (n: bigint) => prePostProblems(epoch(), pool({ claimWindow: n * 86_400n }));
        expect(days(30n)).toEqual([]);
        expect(days(730n)).toEqual([]);
        expect(days(29n)[0]).toMatch(/claim window is 2505600 seconds, outside 30 to 730 days/);
        expect(days(731n)[0]).toMatch(/outside 30 to 730 days/);
        // 365 days typed in milliseconds
        expect(prePostProblems(epoch(), pool({ claimWindow: 31_536_000_000n }))).toHaveLength(1);
    });

    it("refuses a paused pool and leaves that add up to more than the amount", () => {
        expect(prePostProblems(epoch({ total: "1001" }), pool({ paused: true, unallocated: 5000n }))).toEqual([
            "the pool is paused for posting",
            "leaves add up to 1001, more than the epoch amount 1000",
        ]);
    });
});

describe("postedMismatches", () => {
    const posted = { root: ROOT as `0x${string}`, amount: 990n, fromBlock: 1001n, toBlock: 2000n };

    it("passes when the pool recorded exactly the file", () => {
        expect(postedMismatches(epoch(), posted)).toEqual([]);
        expect(postedMismatches(epoch(), { ...posted, root: ROOT.toUpperCase().replace("0X", "0x") as `0x${string}` })).toEqual([]);
    });

    it("compares the posted amount with the leaves' total, not the epoch amount", () => {
        expect(postedMismatches(epoch(), { ...posted, amount: 1000n })).toEqual(["amount: file total 990, pool 1000"]);
    });
});

describe("epochEndBlock", () => {
    it("never passes the finalized block", () => {
        expect(epochEndBlock(10_000n, 9_900n, 64n)).toBe(9_900n);
    });

    it("stays at least `finality` deep when finality is ahead of that", () => {
        expect(epochEndBlock(10_000n, 9_990n, 64n)).toBe(9_936n);
    });

    it("falls back to depth alone where the finalized tag is not served", () => {
        expect(epochEndBlock(10_000n, null, 64n)).toBe(9_936n);
    });
});

describe("endAtOrAfter", () => {
    it("waits until the epoch can end at the block it has to include", async () => {
        const ends = [90n, 95n, 100n, 200n];
        let waits = 0;
        const end = async () => ends.shift()!;
        expect(await endAtOrAfter(100n, end, async () => waits++)).toBe(100n);
        expect(waits).toBe(2);
        expect(await endAtOrAfter(0n, end, async () => waits++)).toBe(200n);
        expect(waits).toBe(2);
    });
});
