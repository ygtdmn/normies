import {
    ContractFunctionExecutionError,
    ContractFunctionRevertedError,
    createPublicClient,
    custom,
    decodeFunctionData,
    encodeFunctionResult,
    multicall3Abi,
    parseAbi,
    RpcRequestError,
    type Hex,
    type PublicClient,
} from "viem";
import { mainnet } from "viem/chains";
import { describe, expect, it } from "vitest";
import { REVSHARE_CONFIG, type RevshareConfig } from "../src/revshare/config.js";
import { readState, type SnapshotAddresses } from "../src/revshare/snapshot.js";

const addresses: SnapshotAddresses = {
    normies: "0x00000000000000000000000000000000000000a0",
    pixelStorage: "0x00000000000000000000000000000000000000b0",
    market: "0x00000000000000000000000000000000000000c0",
};
const ARENA = REVSHARE_CONFIG.arenaStorage as `0x${string}`;
const ALICE = "0x00000000000000000000000000000000000000a1";
const BOB = "0x00000000000000000000000000000000000000b1";

/**
 * A chain with three Normies: #0 and #1 held by Alice, #2 by Bob, #3 burned. Arena balances by id: #1 = 40,
 * #2 = 7, #3 = 99 (a burned Normie's balance waits for rescue). Alice also has 10 pixels on #0 and 5 in her wallet.
 */
function fakeClient(options: { arenaDeployed: boolean }) {
    const calls: string[] = [];
    const owners: Record<number, string> = { 0: ALICE, 1: ALICE, 2: BOB };
    const arena: Record<number, bigint> = { 1: 40n, 2: 7n, 3: 99n };
    const client = {
        async multicall({ contracts }: { contracts: { address: string; functionName: string; args: [bigint | string] }[] }) {
            return contracts.map((c) => {
                calls.push(c.functionName);
                const arg = c.args[0];
                switch (c.functionName) {
                    case "ownerOf": {
                        const owner = owners[Number(arg)];
                        return owner ? { status: "success", result: owner } : { status: "failure", error: REVERTED };
                    }
                    case "attachedOf":
                        return Number(arg) === 0 ? 10n : 0n;
                    case "balanceOf":
                        if (c.address === ARENA) return arena[Number(arg)] ?? 0n;
                        return arg === ALICE ? 5n : 0n;
                    default:
                        throw new Error(`unexpected ${c.functionName}`);
                }
            });
        },
        async getCode({ address }: { address: string }) {
            calls.push(`getCode:${address}`);
            return options.arenaDeployed ? "0x6080" : undefined;
        },
        async readContract() {
            return 1n; // nextListingId: no listings
        },
    };
    return { client: client as unknown as PublicClient, calls };
}

/** What viem reports for a call the contract itself reverted. */
const REVERTED = new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: "ownerOf" }), {
    abi: [],
    functionName: "ownerOf",
});

const pixelsOf = (states: { address: string; pixels: bigint }[]) => Object.fromEntries(states.map((s) => [s.address, s.pixels]));

describe("readState and the Arena", () => {
    it("credits each live Normie's Arena balance to its holder (version 5)", async () => {
        const { client } = fakeClient({ arenaDeployed: true });
        const states = await readState(client, addresses, 100n, REVSHARE_CONFIG);
        expect(pixelsOf(states)).toEqual({ [ALICE]: 10n + 5n + 40n, [BOB]: 7n });
        expect(states.find((s) => s.address === ALICE)?.tokens).toBe(2);
    });

    it("reads nothing from the Arena before its storage was deployed", async () => {
        const { client, calls } = fakeClient({ arenaDeployed: false });
        const states = await readState(client, addresses, 100n, REVSHARE_CONFIG);
        expect(pixelsOf(states)).toEqual({ [ALICE]: 15n, [BOB]: 0n });
        expect(calls.filter((c) => c === "balanceOf")).toHaveLength(2); // the two holders' wallet balances only
    });

    it("leaves older configs exactly as they were, so posted epochs rebuild the same", async () => {
        const { client, calls } = fakeClient({ arenaDeployed: true });
        const v4: RevshareConfig = { ...REVSHARE_CONFIG, version: 4 };
        delete v4.arenaStorage;
        const states = await readState(client, addresses, 100n, v4);
        expect(pixelsOf(states)).toEqual({ [ALICE]: 15n, [BOB]: 0n });
        expect(calls.some((c) => c.startsWith("getCode"))).toBe(false);
    });
});

describe("readState on a node that refuses some requests", { timeout: 30_000 }, () => {
    const ownerAbi = parseAbi(["function ownerOf(uint256 tokenId) view returns (address)"]);
    const NOT_FOUND = "0xdf2d9b42"; // OwnerQueryForNonexistentToken()

    /** viem's own multicall over a node where every Normie but #3 is Alice's. `refuse` picks the ownerOf requests it does not serve. */
    function node(refuse: (firstId: bigint) => boolean) {
        return createPublicClient({
            chain: mainnet,
            transport: custom({
                async request({ method, params }: { method: string; params: [{ data: Hex }] }) {
                    if (method !== "eth_call") return "0x";
                    const { functionName, args } = decodeFunctionData({ abi: multicall3Abi, data: params[0].data });
                    if (functionName !== "aggregate3") throw new Error(functionName);
                    const calls = args[0].map(({ callData }) => {
                        try {
                            return decodeFunctionData({ abi: ownerAbi, data: callData }).args[0];
                        } catch {
                            return null; // attachedOf or balanceOf
                        }
                    });
                    if (calls[0] !== null && refuse(calls[0])) {
                        throw new RpcRequestError({ body: {}, url: "http://node.test", error: { code: -32000, message: "missing trie node" } });
                    }
                    return encodeFunctionResult({
                        abi: multicall3Abi,
                        functionName: "aggregate3",
                        result: calls.map((id) => {
                            if (id === 3n) return { success: false, returnData: NOT_FOUND as Hex };
                            const word = id === null ? 0n : BigInt(ALICE);
                            return { success: true, returnData: `0x${word.toString(16).padStart(64, "0")}` as Hex };
                        }),
                    });
                },
            }),
        });
    }
    const v4: RevshareConfig = { ...REVSHARE_CONFIG, version: 4 };
    delete v4.arenaStorage;
    const read = async (refuse: (firstId: bigint) => boolean) => {
        const client = node(refuse);
        // The listing count is a plain call, not a multicall.
        client.readContract = (async () => 1n) as never;
        return readState(client as PublicClient, addresses, 26_200_000n, v4);
    };

    it("counts a burned Normie for nobody", async () => {
        expect(await read(() => false)).toEqual([{ address: ALICE, tokens: 9_999, pixels: 0n }]);
    });

    it("stops when one chunk of owners could not be read, instead of treating it as burned", async () => {
        await expect(read((firstId) => firstId === 400n)).rejects.toThrow(/missing trie node/);
        await expect(read(() => true)).rejects.toThrow(/missing trie node/);
    });

    it("stops when no Normie has an owner", async () => {
        const { client } = fakeClient({ arenaDeployed: false });
        client.multicall = (async ({ contracts }: { contracts: unknown[] }) =>
            contracts.map(() => ({ status: "failure", error: REVERTED }))) as never;
        await expect(readState(client, addresses, 100n, v4)).rejects.toThrow(/no Normie has an owner at block 100/);
    });
});
