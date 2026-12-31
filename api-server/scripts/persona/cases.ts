/** The fixture cases the Forge tests check byte for byte (the exhaustive run is verify-generator.ts). */
import { canvasStates, syntheticTraits, type Inputs } from "./reference.js";

export interface Case {
  label: string;
  tokenId: number;
  inputs: Inputs;
}

export function cases(): Case[] {
  const states = canvasStates();
  const out: Case[] = [];
  const add = (label: string, tokenId: number, salt: number, state: number) =>
    out.push({ label, tokenId, inputs: { traits: syntheticTraits(tokenId, salt), ...states[state] } });

  // Every canvas state on spread-out ids; 28 cases reach every trait value at least once.
  for (let k = 0; k < 28; k++) add(`spread-${k}`, (k * 3571 + 17) % 10_000, k, k % states.length);
  // The lead agents (role block from their override), untouched and late.
  for (const id of [1, 2, 3, 4, 5]) {
    add(`lead-${id}-untouched`, id, 0, 0);
    add(`lead-${id}-late`, id, 1, 6);
  }
  // The ends of the id range.
  add("id-0", 0, 0, 3);
  add("id-9999", 9999, 2, 5);
  return out;
}
