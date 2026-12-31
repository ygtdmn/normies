/**
 * Pre-cutover check on a mainnet fork: for every Normie the production API serves a persona for, the on-chain
 * NormiesPersona must return the same bytes.
 *
 *   1. anvil --fork-url <mainnet rpc> --port 8549
 *   2. forge script script/DeployPersona.s.sol --rpc-url http://127.0.0.1:8549 --private-key <anvil key> --broadcast
 *   3. PERSONA=0x... FORK_RPC=http://127.0.0.1:8549 pnpm persona:verify-fork
 *
 * Reference: GET {PUBLIC_API_BASE}/agents/persona-preview/:id (x-internal-secret from INTERNAL_SECRET, so it is not
 * rate limited). Transformation count: the production indexer's history, as the API reads it (first page of 50),
 * passed through; COUNT_FALLBACK when empty, which is the API's own `customized ? 1 : 0`.
 *
 * Tokens whose canvas changed after the fork block can differ for that reason alone; they are listed apart. So are
 * burned tokens: the API still serves a preview for them, and for one burned with a V1 canvas edit the indexer says
 * "not customized" while NormiesCanvasStorageV2.isTransformed still sees the old V1 overlay. No live token is affected.
 * Decided Dec 20 2026: the chain's answer stands for those (56 at fork block 26671957), so they never fail the check.
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { getTransformHistory } from "../../src/services/ponder-data.js";
import { COUNT_FALLBACK, PERSONA_ABI } from "./abi.js";

const persona = process.env.PERSONA as Address | undefined;
const forkRpc = process.env.FORK_RPC ?? "http://127.0.0.1:8549";
const apiBase = (process.env.VERIFY_API_BASE ?? process.env.PUBLIC_API_BASE ?? "https://api.normies.art").replace(/\/$/, "");
const secret = process.env.INTERNAL_SECRET;
const concurrency = Number(process.env.CONCURRENCY ?? 6);
const from = Number(process.env.FROM ?? 0);
const to = Number(process.env.TO ?? 9999);
const report = process.env.REPORT;
if (!persona) throw new Error("set PERSONA to NormiesPersona on the fork");

const client = createPublicClient({ transport: http(forkRpc, { timeout: 120_000, retryCount: 5 }) });
const NORMIES = "0x9Eb6E2025B64f340691e424b7fe7022fFDE12438";
const OWNER_OF = parseAbi(["function ownerOf(uint256) view returns (address)"]);

async function burned(id: number): Promise<boolean> {
  try {
    await client.readContract({ address: NORMIES, abi: OWNER_OF, functionName: "ownerOf", args: [BigInt(id)] });
    return false;
  } catch {
    return true;
  }
}

type Outcome =
  | { kind: "match"; id: number }
  | { kind: "mismatch"; id: number; at: number; chain: string; api: string; lastTransformBlock: number | null }
  | { kind: "burned-mismatch"; id: number; at: number }
  | { kind: "api-missing"; id: number; status: number }
  | { kind: "chain-error"; id: number; error: string };

async function apiPersona(id: number): Promise<{ status: number; body: string }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${apiBase}/agents/persona-preview/${id}`, {
        headers: secret ? { "x-internal-secret": secret } : {},
        signal: AbortSignal.timeout(30_000),
      });
      return { status: res.status, body: await res.text() };
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    }
  }
}

async function checkToken(id: number, forkBlock: number): Promise<Outcome> {
  const api = await apiPersona(id);
  if (api.status !== 200) return { kind: "api-missing", id, status: api.status };
  const history = await getTransformHistory(id);
  const count = history.length > 0 ? BigInt(history.length) : COUNT_FALLBACK;
  let chain: string;
  try {
    chain = await client.readContract({ address: persona!, abi: PERSONA_ABI, functionName: "personaJSON", args: [BigInt(id), count] });
  } catch (e) {
    return { kind: "chain-error", id, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
  }
  if (chain === api.body) return { kind: "match", id };
  let at = 0;
  while (at < chain.length && chain[at] === api.body[at]) at++;
  if (await burned(id)) return { kind: "burned-mismatch", id, at };
  const last = history.length ? Number(history[history.length - 1].blockNumber) : null;
  return {
    kind: "mismatch",
    id,
    at,
    chain: chain.slice(Math.max(0, at - 80), at + 80),
    api: api.body.slice(Math.max(0, at - 80), at + 80),
    lastTransformBlock: last !== null && last > forkBlock ? last : null,
  };
}

async function main() {
  const forkBlock = Number(await client.getBlockNumber());
  const owner = await client.readContract({ address: persona!, abi: PERSONA_ABI, functionName: "owner" });
  console.log(`fork block ${forkBlock}, NormiesPersona ${persona}, owner ${owner}, ids ${from}..${to}, api ${apiBase}`);

  const outcomes: Outcome[] = [];
  let next = from;
  const started = Date.now();
  async function worker() {
    while (next <= to) {
      const id = next++;
      outcomes.push(await checkToken(id, forkBlock));
      if (outcomes.length % 500 === 0) {
        const m = outcomes.filter((o) => o.kind === "match").length;
        console.log(`${outcomes.length} done, ${m} match, ${Math.round((Date.now() - started) / 1000)}s`);
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));

  outcomes.sort((a, b) => a.id - b.id);
  const by = (k: Outcome["kind"]) => outcomes.filter((o) => o.kind === k);
  const mismatches = by("mismatch") as Extract<Outcome, { kind: "mismatch" }>[];
  const raced = mismatches.filter((m) => m.lastTransformBlock !== null);
  const real = mismatches.filter((m) => m.lastTransformBlock === null);
  console.log(`\nfork block ${forkBlock}`);
  console.log(`served by the API: ${outcomes.length - by("api-missing").length}`);
  console.log(`  byte-for-byte match: ${by("match").length}`);
  console.log(`  mismatch: ${real.length} (+ ${raced.length} edited after the fork block)`);
  console.log(`  burned token, differs: ${by("burned-mismatch").length}`);
  console.log(`  chain error: ${by("chain-error").length}`);
  console.log(`not served by the API: ${by("api-missing").length}`);
  for (const m of real.slice(0, 10)) console.log(`\n#${m.id} at ${m.at}\n  chain …${JSON.stringify(m.chain)}\n  api   …${JSON.stringify(m.api)}`);
  for (const e of (by("chain-error") as Extract<Outcome, { kind: "chain-error" }>[]).slice(0, 10)) console.log(`#${e.id} chain error: ${e.error}`);
  if (report) {
    writeFileSync(report, JSON.stringify({ forkBlock, persona, outcomes }, null, 1));
    console.log(`report: ${report}`);
  }
  if (real.length > 0 || by("chain-error").length > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
