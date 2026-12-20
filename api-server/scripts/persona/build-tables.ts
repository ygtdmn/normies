/**
 * Builds what the on-chain persona generator needs from persona-tables.ts, and fixtures for its Forge tests.
 *
 *   pnpm persona:build-tables
 *
 * Writes (paths relative to smart-contracts/):
 *   deploy/persona/tables.json       the blob in SSTORE2-sized chunks, and its keccak256
 *   deploy/persona/lead-roles.json   the lead agents' role blocks, written as overrides at deploy
 *   test/fixtures/persona/cases.json inputs (abi-encoded) and the exact JSON the TS generator gives for them
 *
 * Re-run it after any wording change. A changed blob needs a new generator version on-chain.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodeAbiParameters, toHex } from "viem";
import { LEAD_AGENTS } from "../../src/lib/constitution.js";
import { NAME_PREFIXES, SUFFIXES } from "../../src/lib/persona-tables.js";
import { buildBlob, chunks, TYPES } from "./blob.js";
import { cases } from "./cases.js";
import { INPUTS_ABI, OVERRIDE_ABI, expectedJson, leadOverride } from "./reference.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function write(rel: string, data: unknown) {
  const path = resolve(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
  console.log(`wrote ${rel}`);
}

// The generator's name rule assumes 100 × 100 and already-capitalised prefixes (persona.ts capitalises at runtime).
if (NAME_PREFIXES.length !== 100) throw new Error("NAME_PREFIXES must have 100 entries");
for (const t of TYPES) if (SUFFIXES[t].length !== 100) throw new Error(`SUFFIXES.${t} must have 100 entries`);
for (const p of NAME_PREFIXES) if (p.charAt(0) !== p.charAt(0).toUpperCase()) throw new Error(`prefix ${p} not capitalised`);

const blob = buildBlob();
const parts = chunks(blob.bytes);
if (parts.length !== 2) throw new Error(`generator V1 reads exactly 2 chunks, blob needs ${parts.length}`);
write("deploy/persona/tables.json", {
  hash: blob.hash,
  bytes: blob.bytes.length,
  lists: blob.lists.length,
  entries: blob.lists.reduce((a, l) => a + l.items.length, 0),
  chunk0: toHex(parts[0]),
  chunk1: toHex(parts[1]),
});

write("deploy/persona/lead-roles.json", {
  tokenIds: LEAD_AGENTS.map((l) => l.id),
  titles: LEAD_AGENTS.map((l) => l.title),
  texts: LEAD_AGENTS.map((l) => l.teachingPrompt),
});

const all = cases();
write("test/fixtures/persona/cases.json", {
  tablesHash: blob.hash,
  labels: all.map((c) => c.label),
  tokenIds: all.map((c) => c.tokenId),
  inputs: all.map((c) => encodeAbiParameters(INPUTS_ABI, [c.inputs])),
  overrides: all.map((c) => encodeAbiParameters(OVERRIDE_ABI, [leadOverride(c.tokenId)])),
  expected: all.map((c) => toHex(Buffer.from(expectedJson(c.tokenId, c.inputs), "utf8"))),
});

console.log(`blob ${blob.bytes.length} bytes (${blob.textBytes} text), ${parts.map((p) => p.length).join(" + ")}`);
console.log(`hash ${blob.hash}`);
console.log(`${all.length} fixture cases`);
