/**
 * Exhaustive byte-for-byte check of NormiesPersonaGeneratorV1 against the API's generatePersona: every token id
 * 0..9999 × every canvas state in reference.ts × two trait spreads that reach every trait value, with the lead
 * agents' role overrides. Needs a node with the generator deployed (DeployPersona.s.sol against anvil).
 *
 *   GENERATOR=0x... RPC=http://127.0.0.1:8546 pnpm persona:verify-generator
 *
 * Exits non-zero on the first batch with a mismatch and prints the first differing case.
 */
import { createPublicClient, http, type Address } from "viem";
import { GENERATOR_ABI } from "./abi.js";
import { buildBlob } from "./blob.js";
import { canvasStates, expectedJson, leadOverride, syntheticTraits, type Inputs } from "./reference.js";

const generator = process.env.GENERATOR as Address | undefined;
const rpc = process.env.RPC ?? "http://127.0.0.1:8546";
const concurrency = Number(process.env.CONCURRENCY ?? 24);
if (!generator) throw new Error("set GENERATOR to the deployed NormiesPersonaGeneratorV1");

const client = createPublicClient({ transport: http(rpc, { batch: false, timeout: 60_000 }) });

interface Job {
  tokenId: number;
  inputs: Inputs;
  label: string;
}

function* jobs(): Generator<Job> {
  const states = canvasStates();
  for (let tokenId = 0; tokenId < 10_000; tokenId++) {
    for (let s = 0; s < states.length; s++) {
      const salt = s % 2 === 0 ? 0 : 5;
      yield { tokenId, inputs: { traits: syntheticTraits(tokenId, salt), ...states[s] }, label: `id ${tokenId} state ${s}` };
    }
  }
}

async function check(job: Job): Promise<string | null> {
  const got = await client.readContract({
    address: generator!,
    abi: GENERATOR_ABI,
    functionName: "generateJSON",
    args: [BigInt(job.tokenId), job.inputs, leadOverride(job.tokenId)],
  });
  const want = expectedJson(job.tokenId, job.inputs);
  if (got === want) return null;
  let i = 0;
  while (i < got.length && got[i] === want[i]) i++;
  return `${job.label}: differs at char ${i}\n  chain: …${JSON.stringify(got.slice(Math.max(0, i - 60), i + 60))}\n  api:   …${JSON.stringify(want.slice(Math.max(0, i - 60), i + 60))}`;
}

async function main() {
  const onchainHash = await client.readContract({ address: generator!, abi: GENERATOR_ABI, functionName: "tablesHash" });
  const localHash = buildBlob().hash;
  if (onchainHash !== localHash) throw new Error(`tables hash ${onchainHash} != local build ${localHash}`);

  const started = Date.now();
  let done = 0;
  let mismatches = 0;
  const it = jobs();
  const failures: string[] = [];
  async function worker() {
    for (let next = it.next(); !next.done; next = it.next()) {
      const err = await check(next.value);
      done++;
      if (err) {
        mismatches++;
        if (failures.length < 5) failures.push(err);
      }
      if (done % 10_000 === 0) console.log(`${done} checked, ${mismatches} mismatches, ${Math.round((Date.now() - started) / 1000)}s`);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  console.log(`done: ${done} personas, ${mismatches} mismatches, ${Math.round((Date.now() - started) / 1000)}s`);
  for (const f of failures) console.log(f);
  if (mismatches > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
