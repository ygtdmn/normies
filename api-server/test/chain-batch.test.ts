import { afterEach, expect, it, vi } from "vitest";
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, multicall3Abi, toFunctionSelector, type Hex } from "viem";

// Config is evaluated at import time and the chain client needs an RPC; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";
process.env.RPC_URL = "http://rpc.test";
process.env.CHAIN_ID = "1";
process.env.CANVAS_V2_ADDRESS = "0x0000000000000000000000000000000000000003";
process.env.CANVAS_STORAGE_V2_ADDRESS = "0x0000000000000000000000000000000000000004";
process.env.MARKET_ADDRESS = "0x0000000000000000000000000000000000000005";
process.env.REVENUE_POOL_ADDRESS = "0x0000000000000000000000000000000000000006";
process.env.ROYALTY_SPLITTER_ADDRESS = "0x0000000000000000000000000000000000000007";

const word = (value: bigint) => encodeAbiParameters([{ type: "uint256" }], [value]);
/** What each contract function returns; anything else reverts. */
const returns: Record<string, Hex> = {
    [toFunctionSelector("getEthBalance(address)")]: word(1000n),
    [toFunctionSelector("outstanding()")]: word(400n),
    [toFunctionSelector("claimWindow()")]: word(100n),
    [toFunctionSelector("paused()")]: word(0n),
    [toFunctionSelector("nextEpochId()")]: word(2n),
    [toFunctionSelector("weth()")]: word(8n),
    [toFunctionSelector("cursorToBlock()")]: word(9n),
    [toFunctionSelector("balanceOf(address)")]: word(300n),
    [toFunctionSelector("poolBps()")]: word(5000n),
};
const requests: number[] = [];

/** A node that answers Multicall3's aggregate3. */
function node(body: { id: number; method: string; params: [{ data: Hex }] }) {
    expect(body.method).toBe("eth_call");
    const { args } = decodeFunctionData({ abi: multicall3Abi, data: body.params[0].data });
    const calls = args![0] as readonly { callData: Hex }[];
    requests.push(calls.length);
    const result = calls.map(({ callData }) => {
        const returnData = returns[callData.slice(0, 10)];
        return { success: returnData !== undefined, returnData: returnData ?? "0x" };
    });
    return Response.json({ jsonrpc: "2.0", id: body.id, result: encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result }) });
}

afterEach(() => vi.unstubAllGlobals());

it("the pool status takes two requests to the node", async () => {
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) =>
        input.startsWith("http://rpc.test") ? node(JSON.parse(init!.body as string)) : Response.json({ error: "not found" }, { status: 404 }),
    );
    const { getPoolStatus } = await import("../src/services/revshare-data.js");
    const { publicClient } = await import("../src/services/chain.js");
    // 600 ETH unreserved, 300 WETH, and half of the splitter's 1300.
    const expected = { balanceWei: "1000", outstandingWei: "400", availableWei: "1550", nextEpochId: "2", splitter: { ethWei: "1000", wethWei: "300", poolBps: 5000 } };
    expect(await getPoolStatus()).toMatchObject(expected);
    expect(requests).toEqual([7, 4]);

    // A read that reverts fails alone.
    const abi = [{ type: "function", name: "missing", inputs: [], outputs: [], stateMutability: "view" }] as const;
    const address = "0x0000000000000000000000000000000000000006";
    const [balance, missing] = await Promise.allSettled([publicClient.getBalance({ address }), publicClient.readContract({ address, abi, functionName: "missing" })]);
    expect(balance).toEqual({ status: "fulfilled", value: 1000n });
    expect(missing.status).toBe("rejected");
});
