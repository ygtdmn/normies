/**
 * Packs persona-tables.ts into the table blob NormiesPersonaGeneratorV1 reads.
 *
 * Layout (all integers big-endian):
 *   u16 listCount
 *   listCount × (u16 firstEntry, u16 count)        list directory, in LISTS order (ids = L_* in the generator)
 *   u16 entryCount
 *   entryCount × (u16 textOffset, u16 length)      one entry per list item; identical strings share their text
 *   text                                           UTF-8, placeholders replaced by single control bytes
 *
 * The list order below must match the L_* constants in src/persona/NormiesPersonaGeneratorV1.sol, and the
 * placeholder codes must match its P_* constants. The byte-for-byte checks catch any drift.
 */
import { keccak256, toHex } from "viem";
import { CONSTITUTIONAL_PROMPT_BLOCK } from "../../src/lib/constitution.js";
import { TRAIT_CATEGORIES } from "../../src/lib/traits.js";
import * as T from "../../src/lib/persona-tables.js";

export const TYPES = ["Human", "Cat", "Alien", "Agent"] as const;
const BANDS = T.CANVAS_BANDS;
const BANDS_CUSTOMIZED = ["early", "mid", "late"] as const;

/** Control bytes standing in for `{placeholders}`. 0x0a (newline) is real text, so it is never a code. */
export const PLACEHOLDERS: Record<string, number> = {
  id: 0x01,
  name: 0x02,
  level: 0x03,
  ap: 0x04,
  n: 0x05,
  s: 0x06,
  es: 0x07,
  type: 0x08,
  gender: 0x0b,
  age: 0x0c,
  hair: 0x0e,
  face: 0x0f,
  eyes: 0x10,
  expression: 0x11,
  accessory: 0x12,
  backstory: 0x13,
  style: 0x14,
  added: 0x15,
  removed: 0x16,
  net: 0x17,
  roleTitle: 0x18,
  roleText: 0x19,
};

function values(category: string): readonly string[] {
  const c = TRAIT_CATEGORIES.find((x) => x.name === category);
  if (!c) throw new Error(`unknown trait category ${category}`);
  return c.values;
}

/** A trait-keyed map as a list aligned to the on-chain trait indices; a missing key becomes "" (skipped). */
function byTrait(category: string, map: Record<string, string>, required: boolean): string[] {
  return values(category).map((v) => {
    const s = map[v];
    if (s === undefined && required) throw new Error(`${category} "${v}" has no entry`);
    return s ?? "";
  });
}

function perType<V>(map: Record<string, V>): V[] {
  return TYPES.map((t) => {
    if (!(t in map)) throw new Error(`type ${t} missing`);
    return map[t];
  });
}

export interface List {
  name: string;
  items: string[];
}

/** Every list, in L_* id order. */
export function lists(): List[] {
  const out: List[] = [];
  const add = (name: string, items: string[]) => out.push({ name, items: [...items] });

  add("PREFIXES", T.NAME_PREFIXES); // 0
  perType(T.SUFFIXES).forEach((l, i) => add(`SUFFIXES_${TYPES[i]}`, l)); // 1-4
  perType(T.TYPE_ARCHETYPES).forEach((a, i) => add(`BASES_${TYPES[i]}`, a.bases)); // 5-8
  add("STYLES", perType(T.TYPE_ARCHETYPES).map((a) => a.style)); // 9
  perType(T.TYPE_ARCHETYPES).forEach((a, i) => add(`ARCHETYPE_QUIRKS_${TYPES[i]}`, a.quirks)); // 10-13
  add("EXPRESSION_MOD", byTrait("Expression", T.EXPRESSION_MOD, false)); // 14
  add("EYES_MOD", byTrait("Eyes", T.EYES_MOD, false)); // 15
  add("ACCESSORY_MOD", byTrait("Accessory", T.ACCESSORY_MOD, false)); // 16
  add("GENDER_MOD", byTrait("Gender", T.GENDER_MOD, false)); // 17
  add("AGE_MOD", byTrait("Age", T.AGE_MOD, false)); // 18
  add("HAIR_MOD", byTrait("Hair Style", T.HAIR_MOD, false)); // 19
  add("FACE_MOD", byTrait("Facial Feature", T.FACE_MOD, false)); // 20
  add("TONE_BY_EXPRESSION", byTrait("Expression", T.TONE_BY_EXPRESSION, false)); // 21
  add("PACE_BY_AGE", byTrait("Age", T.PACE_BY_AGE, false)); // 22
  add("FOCUS_BY_EYES", byTrait("Eyes", T.FOCUS_BY_EYES, false)); // 23
  add("HAIR_QUIRKS", byTrait("Hair Style", T.HAIR_QUIRKS, false)); // 24
  add("FACE_QUIRKS", byTrait("Facial Feature", T.FACE_QUIRKS, false)); // 25
  add("ACCESSORY_QUIRKS", byTrait("Accessory", T.ACCESSORY_QUIRKS, false)); // 26
  BANDS.forEach((b) => add(`BAND_PERSONALITY_${b}`, T.CANVAS_BAND_PERSONALITY[b])); // 27-30
  BANDS.forEach((b) => add(`BAND_VOICE_${b}`, T.CANVAS_BAND_VOICE[b])); // 31-34
  BANDS.forEach((b) => add(`BAND_QUIRKS_${b}`, T.CANVAS_BAND_QUIRKS[b])); // 35-38
  perType(T.GREETING_OPENERS).forEach((l, i) => add(`OPENERS_${TYPES[i]}`, l)); // 39-42
  values("Expression").forEach((e) => {
    const l = T.EXPRESSION_FLAVORS[e];
    if (!l) throw new Error(`expression flavor "${e}" missing`);
    add(`EXPRESSION_FLAVORS_${e}`, l); // 43-49
  });
  BANDS_CUSTOMIZED.forEach((b) => add(`GREETING_FLAVORS_${b}`, T.CUSTOMIZED_GREETING_FLAVORS[b])); // 50-52
  add("UNTOUCHED_FLAVORS", T.UNTOUCHED_FLAVORS); // 53
  perType(T.ORIGIN_VARIANTS).forEach((l, i) => add(`ORIGINS_${TYPES[i]}`, l)); // 54-57
  add("CUSTOMIZED_VARIANTS", T.CUSTOMIZED_VARIANTS); // 58
  add("LEVEL_VARIANTS", T.LEVEL_VARIANTS); // 59
  add("UNTOUCHED_VARIANTS", T.UNTOUCHED_VARIANTS); // 60
  perType(T.TAGLINES).forEach((l, i) => add(`TAGLINES_${TYPES[i]}`, l)); // 61-64
  BANDS.forEach((b) => add(`TAGLINE_EXTRAS_${b}`, T.BAND_TAGLINE_ADDITIONS[b])); // 65-68
  add("PROMPT", [
    T.PROMPT_HEAD, // 0
    T.PROMPT_LIST_ITEM, // 1
    T.PROMPT_STYLE, // 2
    T.PROMPT_HISTORY_CUSTOMIZED, // 3
    T.PROMPT_HISTORY_DIFF, // 4
    T.PROMPT_HISTORY_UNTOUCHED, // 5
    T.PROMPT_RULES, // 6
    CONSTITUTIONAL_PROMPT_BLOCK, // 7
    T.PROMPT_ROLE, // 8
  ]); // 69
  for (const c of TRAIT_CATEGORIES) add(`TRAIT_NAMES_${c.name}`, [...c.values]); // 70-77
  return out;
}

/** UTF-8 bytes of a template with each `{placeholder}` replaced by its code byte. */
export function encodeText(s: string): Uint8Array {
  const raw = Buffer.from(s, "utf8");
  for (const b of raw) {
    if (b < 0x20 && b !== 0x0a) throw new Error(`control byte 0x${b.toString(16)} in text: ${s.slice(0, 60)}`);
  }
  const replaced = s.replace(/\{([a-zA-Z]+)\}/g, (m, k: string) => {
    const code = PLACEHOLDERS[k];
    if (code === undefined) throw new Error(`unknown placeholder ${m} in: ${s.slice(0, 60)}`);
    return String.fromCharCode(code);
  });
  if (/[{}]/.test(replaced)) throw new Error(`stray brace in: ${s.slice(0, 60)}`);
  return Buffer.from(replaced, "utf8");
}

const u16 = (n: number) => {
  if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 overflow: ${n}`);
  return [n >> 8, n & 0xff];
};

export interface Blob {
  bytes: Uint8Array;
  hash: `0x${string}`;
  lists: List[];
  textBytes: number;
}

export function buildBlob(): Blob {
  const all = lists();
  const text: number[] = [];
  const seen = new Map<string, number>();
  const entries: number[] = [];
  const dir: number[] = [];
  let entry = 0;
  for (const l of all) {
    dir.push(...u16(entry), ...u16(l.items.length));
    for (const item of l.items) {
      const enc = encodeText(item);
      const key = Buffer.from(enc).toString("hex");
      let off = seen.get(key);
      if (off === undefined) {
        off = text.length;
        seen.set(key, off);
        text.push(...enc);
      }
      entries.push(...u16(off), ...u16(enc.length));
      entry++;
    }
  }
  const bytes = Uint8Array.from([...u16(all.length), ...dir, ...u16(entry), ...entries, ...text]);
  return { bytes, hash: keccak256(toHex(bytes)), lists: all, textBytes: text.length };
}

/** SSTORE2 holds at most 24,575 bytes per pointer. Splits the blob into that many chunks, in order. */
export const SSTORE2_MAX = 24_575;
export function chunks(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += SSTORE2_MAX) out.push(bytes.slice(i, i + SSTORE2_MAX));
  return out;
}
