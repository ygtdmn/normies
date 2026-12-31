/**
 * The TypeScript side of the byte-for-byte checks: what the API's generatePersona gives for a set of generator
 * inputs, plus the ABI shapes of the on-chain structs.
 */
import { hexToBytes, type Hex } from "viem";
import { getLeadConfig } from "../../src/lib/constitution.js";
import { generatePersona } from "../../src/lib/persona.js";
import { TRAIT_CATEGORIES } from "../../src/lib/traits.js";

export const INPUTS_ABI = [
  {
    type: "tuple",
    components: [
      { name: "traits", type: "bytes8" },
      { name: "customized", type: "bool" },
      { name: "level", type: "uint256" },
      { name: "actionPoints", type: "uint256" },
      { name: "transformationCount", type: "uint256" },
      { name: "hasDiff", type: "bool" },
      { name: "added", type: "uint256" },
      { name: "removed", type: "uint256" },
    ],
  },
] as const;

export const OVERRIDE_ABI = [
  {
    type: "tuple",
    components: [
      { name: "fieldMask", type: "uint8" },
      { name: "tagline", type: "string" },
      { name: "backstory", type: "string" },
      { name: "personalityTraits", type: "string[]" },
      { name: "communicationStyle", type: "string" },
      { name: "quirks", type: "string[]" },
      { name: "greeting", type: "string" },
      { name: "roleTitle", type: "string" },
      { name: "roleText", type: "string" },
    ],
  },
] as const;

export interface Inputs {
  traits: Hex;
  customized: boolean;
  level: bigint;
  actionPoints: bigint;
  transformationCount: bigint;
  hasDiff: boolean;
  added: bigint;
  removed: bigint;
}

export interface Override {
  fieldMask: number;
  tagline: string;
  backstory: string;
  personalityTraits: string[];
  communicationStyle: string;
  quirks: string[];
  greeting: string;
  roleTitle: string;
  roleText: string;
}

export const ROLE_BIT = 1 << 6;

export const EMPTY_OVERRIDE: Override = {
  fieldMask: 0,
  tagline: "",
  backstory: "",
  personalityTraits: [],
  communicationStyle: "",
  quirks: [],
  greeting: "",
  roleTitle: "",
  roleText: "",
};

/** The override the deploy script writes for a lead agent (role block only), or the empty one. */
export function leadOverride(tokenId: number): Override {
  const lead = getLeadConfig(tokenId);
  if (!lead) return EMPTY_OVERRIDE;
  return { ...EMPTY_OVERRIDE, fieldMask: ROLE_BIT, roleTitle: lead.title, roleText: lead.teachingPrompt };
}

/** Trait indices (bytes8, NormiesStorage order) to the attribute map the API decodes. */
export function attributesOf(traits: Hex): Record<string, string> {
  const bytes = hexToBytes(traits);
  const out: Record<string, string> = {};
  TRAIT_CATEGORIES.forEach((c, i) => {
    const v = c.values[bytes[i]];
    if (v === undefined) throw new Error(`bad ${c.name} index ${bytes[i]}`);
    out[c.name] = v;
  });
  return out;
}

export function traitsHex(indices: number[]): Hex {
  return `0x${indices.map((i) => i.toString(16).padStart(2, "0")).join("")}` as Hex;
}

/** JSON.stringify(generatePersona(...)): the body of /agents/persona-preview for these inputs. */
export function expectedJson(tokenId: number, inputs: Inputs): string {
  const persona = generatePersona(
    BigInt(tokenId),
    { attributes: attributesOf(inputs.traits) },
    {
      customized: inputs.customized,
      level: Number(inputs.level),
      actionPoints: Number(inputs.actionPoints),
      transformationCount: Number(inputs.transformationCount),
    },
    inputs.hasDiff
      ? {
          addedCount: Number(inputs.added),
          removedCount: Number(inputs.removed),
          netChange: Number(inputs.added) - Number(inputs.removed),
        }
      : null,
    [],
  );
  return JSON.stringify(persona);
}

/** Canvas states that cover every band, singular and plural counts, and positive, negative and zero diffs. */
export function canvasStates(): Omit<Inputs, "traits">[] {
  const s = (customized: boolean, ap: number, n: number, diff?: [number, number]) => ({
    customized,
    level: BigInt(Math.floor(ap / 10) + 1),
    actionPoints: BigInt(ap),
    transformationCount: BigInt(n),
    hasDiff: !!diff,
    added: BigInt(diff?.[0] ?? 0),
    removed: BigInt(diff?.[1] ?? 0),
  });
  return [
    s(false, 0, 0),
    s(false, 37, 0), // attached pixels but no overlay: still untouched
    s(true, 4, 1, [3, 0]), // early, level 1 (no level clause)
    s(true, 15, 2, [3, 9]), // early, level 2, negative net
    s(true, 35, 1), // mid, singular, no diff
    s(true, 52, 50, [0, 0]), // mid/late boundary (level 6 = late), zero net, capped count
    s(true, 1490, 0, [734, 120]), // late, count fallback 0
  ];
}

/** A spread of trait records that reaches every value of every category within 21 ids. */
export function syntheticTraits(id: number, salt = 0): Hex {
  return traitsHex(TRAIT_CATEGORIES.map((c, i) => (id * (i + 3) + i * 7 + salt) % c.values.length));
}
