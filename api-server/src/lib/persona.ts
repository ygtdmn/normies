/**
 * Deterministic per-token persona generator.
 *
 * Inputs are immutable mint traits + live canvas state. Output is the same on
 * every call given the same inputs — pure in-memory string work, no I/O.
 *
 * Canvas-aware fields: backstory, tagline, greeting, personalityTraits,
 * communicationStyle, quirks, systemPrompt. The seeded picks shift in discrete
 * steps as the Normie crosses canvas bands (untouched → early → mid → late), and
 * the text also quotes the live level, action points, transformation count and
 * pixel diff, so a customized Normie's text changes with every canvas action.
 *
 * Frozen fields: name, type. Same Normie, same name, forever.
 *
 * All wording lives in persona-tables.ts, shared with the on-chain generator
 * (NormiesPersonaGeneratorV1), which must produce these exact bytes.
 */

import { CONSTITUTIONAL_PROMPT_BLOCK, getLeadConfig } from "./constitution.js";
import {
  ACCESSORY_MOD,
  ACCESSORY_QUIRKS,
  AGE_MOD,
  BAND_TAGLINE_ADDITIONS,
  CANVAS_BAND_PERSONALITY,
  CANVAS_BAND_QUIRKS,
  CANVAS_BAND_VOICE,
  CUSTOMIZED_GREETING_FLAVORS,
  CUSTOMIZED_VARIANTS,
  EXPRESSION_FLAVORS,
  EXPRESSION_MOD,
  EYES_MOD,
  FACE_MOD,
  FACE_QUIRKS,
  FOCUS_BY_EYES,
  GENDER_MOD,
  GREETING_OPENERS,
  HAIR_MOD,
  HAIR_QUIRKS,
  LEVEL_VARIANTS,
  NAME_PREFIXES,
  ORIGIN_VARIANTS,
  PACE_BY_AGE,
  PROMPT_HEAD,
  PROMPT_HISTORY_CUSTOMIZED,
  PROMPT_HISTORY_DIFF,
  PROMPT_HISTORY_UNTOUCHED,
  PROMPT_LIST_ITEM,
  PROMPT_ROLE,
  PROMPT_RULES,
  PROMPT_STYLE,
  SUFFIXES,
  TAGLINES,
  TONE_BY_EXPRESSION,
  TYPE_ARCHETYPES,
  UNTOUCHED_FLAVORS,
  UNTOUCHED_VARIANTS,
  fill,
  type CanvasBand,
} from "./persona-tables.js";

export interface PersonaTraits {
  /** Normalized trait map (Type / Gender / Age / Expression / Eyes / Accessory / Hair Style / Facial Feature). */
  attributes: Record<string, string>;
}

export interface PersonaCanvas {
  customized: boolean;
  level: number;
  actionPoints: number;
  /** Mirrors THEHIVE's `versions.length` — used in backstory + ON-CHAIN HISTORY block. */
  transformationCount: number;
  delegate?: string;
}

export interface PersonaCanvasDiff {
  addedCount: number;
  removedCount: number;
  netChange: number;
}

export interface PersonaVersion {
  version: number;
  changeCount?: number;
  newPixelCount?: number;
  transformer?: string;
  blockNumber?: string;
  timestamp?: string;
  txHash?: string;
}

export interface Persona {
  name: string;
  type: string;
  tagline: string;
  backstory: string;
  personalityTraits: string[];
  communicationStyle: string;
  quirks: string[];
  greeting: string;
  /** Full LLM system prompt. Identity + backstory + personality + rules + constitution + lead-agent overlay. */
  systemPrompt: string;
}

// ── Seeded RNG ──────────────────────────────────────────────────────

function seededRandom(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) & 0xffffffff;
    return (s >>> 0) / 0xffffffff;
  };
}

function pick<T>(arr: T[], rand: () => number): T {
  return arr[Math.floor(rand() * arr.length)];
}

// ── Canvas band (4 life stages) ─────────────────────────────────────

function canvasBand(canvas: PersonaCanvas): CanvasBand {
  if (!canvas.customized) return "untouched";
  if (canvas.level <= 2) return "early";
  if (canvas.level <= 5) return "mid";
  return "late";
}

/** `{n}`, `{s}` and `{es}` for a transformation count. */
function countVars(n: number): Record<string, string | number> {
  return { n, s: n !== 1 ? "s" : "", es: n !== 1 ? "es" : "" };
}

// ── Naming bijection ────────────────────────────────────────────────

function generateName(id: number, type: string): string {
  const prefixes = NAME_PREFIXES; // 100
  const suffixes = SUFFIXES[type] || SUFFIXES.Human; // 100
  const total = prefixes.length * suffixes.length; // 10,000
  // gcd(7919, 10000) = 1 → bijection on {0..9999}, zero collisions.
  const slot = (7919 * id + 3571) % total;
  const pi = slot % prefixes.length;
  const si = Math.floor(slot / prefixes.length);
  const raw = prefixes[pi] + suffixes[si];
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// ── Backstory ───────────────────────────────────────────────────────

function generateBackstory(
  id: number,
  type: string,
  canvas: PersonaCanvas,
  rand: () => number,
): string {
  const variants = ORIGIN_VARIANTS[type] || ORIGIN_VARIANTS.Human;
  let story = fill(pick(variants, rand), { id });

  if (canvas.customized) {
    story += fill(pick(CUSTOMIZED_VARIANTS, rand), countVars(canvas.transformationCount));
    if (canvas.level > 1) {
      story += fill(pick(LEVEL_VARIANTS, rand), { level: canvas.level, ap: canvas.actionPoints });
    }
  } else {
    story += pick(UNTOUCHED_VARIANTS, rand);
  }

  return story;
}

// ── System prompt assembly ─────────────────────────────────────────

function buildSystemPrompt(
  id: number,
  name: string,
  type: string,
  traits: PersonaTraits,
  canvas: PersonaCanvas,
  canvasDiff: PersonaCanvasDiff | null,
  personality: string[],
  backstory: string,
  communicationStyle: string,
  quirks: string[],
): string {
  const t = traits.attributes;

  let prompt = fill(PROMPT_HEAD, {
    name,
    id,
    type,
    gender: t["Gender"] || "Unknown",
    age: t["Age"] || "Unknown",
    hair: t["Hair Style"] || "Unknown",
    face: t["Facial Feature"] || "Unknown",
    eyes: t["Eyes"] || "Unknown",
    expression: t["Expression"] || "Unknown",
    accessory: t["Accessory"] || "Unknown",
    backstory,
  });
  prompt += personality.map((p) => PROMPT_LIST_ITEM + p).join("\n");
  prompt += fill(PROMPT_STYLE, { style: communicationStyle });
  prompt += quirks.map((q) => PROMPT_LIST_ITEM + q).join("\n");

  if (canvas.customized) {
    prompt += fill(PROMPT_HISTORY_CUSTOMIZED, {
      level: canvas.level,
      ap: canvas.actionPoints,
      n: canvas.transformationCount,
    });
    if (canvasDiff) {
      prompt += fill(PROMPT_HISTORY_DIFF, {
        added: canvasDiff.addedCount,
        removed: canvasDiff.removedCount,
        net: canvasDiff.netChange,
      });
    }
  } else {
    prompt += PROMPT_HISTORY_UNTOUCHED;
  }

  prompt += PROMPT_RULES;
  prompt += CONSTITUTIONAL_PROMPT_BLOCK;

  const leadConfig = getLeadConfig(id);
  if (leadConfig) {
    prompt += fill(PROMPT_ROLE, { roleTitle: leadConfig.title, roleText: leadConfig.teachingPrompt });
  }

  return prompt;
}

// ── Public: generate a full persona from on-chain data ─────────────

export function generatePersona(
  tokenId: bigint,
  traits: PersonaTraits,
  canvas: PersonaCanvas,
  canvasDiff: PersonaCanvasDiff | null,
  // Kept as a parameter so the registry route still receives versions, but
  // we only use canvas.transformationCount internally — versions are
  // metadata for the API layer, not the persona algorithm.
  _versions: PersonaVersion[],
): Persona {
  const numericId = Number(tokenId);
  const rand = seededRandom(numericId);

  const t = traits.attributes;
  const type = t["Type"] || "Human";
  const gender = t["Gender"] || "Non-Binary";
  const age = t["Age"] || "Young";
  const hairStyle = t["Hair Style"] || "";
  const facialFeature = t["Facial Feature"] || "";
  const expression = t["Expression"] || "Neutral";
  const eyes = t["Eyes"] || "No Glasses";
  const accessory = t["Accessory"] || "No Accessories";

  const name = generateName(numericId, type);
  const archetype = TYPE_ARCHETYPES[type] || TYPE_ARCHETYPES.Human;
  const archetypeBase = pick(archetype.bases, rand);
  const band = canvasBand(canvas);

  // Personality stack: trait-specific layers FIRST (high variance),
  // foundational Type base next-to-last, canvas-band overlay last.
  const personalityTraits = [
    HAIR_MOD[hairStyle],
    FACE_MOD[facialFeature],
    ACCESSORY_MOD[accessory],
    EYES_MOD[eyes],
    EXPRESSION_MOD[expression],
    AGE_MOD[age],
    GENDER_MOD[gender],
    archetypeBase,
    pick(CANVAS_BAND_PERSONALITY[band], rand),
  ].filter(Boolean);

  const backstory = generateBackstory(numericId, type, canvas, rand);

  let taglinePool = TAGLINES[type] || TAGLINES.Human;
  const taglineExtras = BAND_TAGLINE_ADDITIONS[band].map((x) =>
    fill(x, { level: canvas.level, n: canvas.transformationCount }),
  );
  if (taglineExtras.length > 0) taglinePool = [...taglinePool, ...taglineExtras];
  const tagline = pick(taglinePool, rand);

  // Communication style: high-variance trait modifiers FIRST, Type base
  // next, canvas-band voice modifier LAST.
  const communicationStyle = [
    FOCUS_BY_EYES[eyes],
    TONE_BY_EXPRESSION[expression],
    PACE_BY_AGE[age],
    archetype.style,
    pick(CANVAS_BAND_VOICE[band], rand),
  ]
    .filter(Boolean)
    .join(", ");

  // Quirks: trait-keyed quirks LEAD, archetype 3-subset MIDDLE,
  // canvas-band quirk LAST.
  const archetypeQuirkPool = [...archetype.quirks];
  const archetypeQuirks: string[] = [];
  const want = Math.min(3, archetypeQuirkPool.length);
  for (let i = 0; i < want; i++) {
    const idx = Math.floor(rand() * archetypeQuirkPool.length);
    archetypeQuirks.push(archetypeQuirkPool.splice(idx, 1)[0]);
  }
  const quirks = [
    HAIR_QUIRKS[hairStyle],
    FACE_QUIRKS[facialFeature],
    ACCESSORY_QUIRKS[accessory],
    ...archetypeQuirks,
    pick(CANVAS_BAND_QUIRKS[band], rand),
  ].filter(Boolean);

  // Greeting: opener + expression flavor + canvas-flavor (banded).
  const opener = fill(pick(GREETING_OPENERS[type] || GREETING_OPENERS.Human, rand), { name, id: numericId });
  const expressionFlavor = pick(EXPRESSION_FLAVORS[expression] || EXPRESSION_FLAVORS.Neutral, rand);
  const canvasFlavor = canvas.customized
    ? fill(pick(CUSTOMIZED_GREETING_FLAVORS[band === "untouched" ? "early" : band], rand), {
        level: canvas.level,
        ap: canvas.actionPoints,
        ...countVars(canvas.transformationCount),
      })
    : pick(UNTOUCHED_FLAVORS, rand);
  const greeting = `${opener} ${expressionFlavor} ${canvasFlavor}`;

  const systemPrompt = buildSystemPrompt(
    numericId,
    name,
    type,
    traits,
    canvas,
    canvasDiff,
    personalityTraits,
    backstory,
    communicationStyle,
    quirks,
  );

  return {
    name,
    type,
    tagline,
    backstory,
    personalityTraits,
    communicationStyle,
    quirks,
    greeting,
    systemPrompt,
  };
}

/**
 * Compose an ERC-8004 metadata description from a persona, clamped to 500 chars
 * (the spec's recommended ceiling).
 */
export function personaToDescription(persona: Persona): string {
  const description = `${persona.tagline}. ${persona.backstory}`.replace(/\s+/g, " ").trim();
  return description.length <= 500 ? description : description.slice(0, 497) + "…";
}
