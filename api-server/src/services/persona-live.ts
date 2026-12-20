/**
 * Compose a full Persona from live on-chain + indexer state. Pure read helper,
 * no DB access — feeds the agentURI endpoints (info / metadata / agent-card)
 * and the lab's awakening-time persona-preview endpoint.
 *
 * PERSONA_SOURCE (config.ts) picks the generator: the TypeScript one below
 * (local), the on-chain NormiesPersona (chain), or local with a background
 * comparison against the chain (shadow). Both give the same bytes for every
 * token without a team override; the chain one also applies overrides.
 *
 * Trait reads are cached for the lifetime of the process (traits are
 * immutable post-mint); canvas reads share the existing short-TTL canvas
 * caches; transformation history comes from the required Ponder indexer.
 */

import {
    generatePersona,
    type Persona,
    type PersonaCanvasDiff,
    type PersonaVersion,
} from "../lib/persona.js";
import { computePixelDiff } from "../lib/diff.js";
import { getDecodedTraits } from "./token-data.js";
import { getCanvasInfo, getTransformData } from "./canvas-data.js";
import { getActiveBaseImageData } from "./zombie-data.js";
import { getBurnedToken, getTransformHistory } from "./ponder-data.js";
import { publicClient } from "./chain.js";
import { PERSONA_ADDRESS, PERSONA_SOURCE } from "../config.js";
import { PERSONA_ABI, chainTransformationCount } from "../lib/persona-abi.js";

export async function buildLivePersona(tokenId: number): Promise<Persona> {
    const history = await getTransformHistory(tokenId);
    if (PERSONA_SOURCE === "chain") {
        // The chain reads traits and canvas state itself; only the indexed transform count is passed in.
        try {
            return parseChainPersona(await readChainPersonaJSON(tokenId, history.length));
        } catch (err) {
            noteChainFailure("personaJSON", tokenId, err);
            return buildLocalPersona(tokenId, history);
        }
    }

    const persona = await buildLocalPersona(tokenId, history);
    if (PERSONA_SOURCE === "shadow") shadowCompare(tokenId, history.length, persona);
    return persona;
}

type TransformHistory = Awaited<ReturnType<typeof getTransformHistory>>;

async function buildLocalPersona(tokenId: number, history: TransformHistory): Promise<Persona> {
    const [attributes, canvas] = await Promise.all([
        getDecodedTraits(tokenId),
        getCanvasInfo(tokenId),
    ]);

    let diff: PersonaCanvasDiff | null = null;
    if (canvas.customized) {
        try {
            const [base, transform] = await Promise.all([
                getActiveBaseImageData(tokenId),
                getTransformData(tokenId),
            ]);
            diff = computePixelDiff(base, transform);
        } catch {
            // Pixel diff is an optional enrichment; persona generation
            // doesn't require it. Leave null on read failure.
        }
    }

    const versions: PersonaVersion[] = history.map((t) => ({
        version: t.version ?? 0,
        changeCount: t.changeCount,
        newPixelCount: t.newPixelCount,
        transformer: t.transformer,
        blockNumber: t.blockNumber,
        timestamp: t.timestamp,
        txHash: t.txHash,
    }));

    const transformationCount = versions.length || (canvas.customized ? 1 : 0);

    return generatePersona(
        BigInt(tokenId),
        { attributes },
        {
            customized: canvas.customized,
            level: canvas.level,
            actionPoints: canvas.actionPoints,
            transformationCount,
            delegate: canvas.delegate,
        },
        diff,
        versions,
    );
}

/**
 * Lightweight identity-only persona — just name + type derived from immutable
 * traits, no canvas reads. Used by gallery / picker lookups where the full
 * persona is overkill. Returns the same name/type that `buildLivePersona`
 * would yield. In chain mode it reads NormiesPersona.identityOf once per token
 * and keeps it for the life of the process: overrides can't change name or type.
 */
export async function buildAgentIdentity(
    tokenId: number,
): Promise<{ tokenId: number; name: string; type: string; traits: Record<string, string> }> {
    const attributes = await getDecodedTraits(tokenId);
    if (PERSONA_SOURCE === "chain") {
        const identity = await chainIdentity(tokenId);
        if (identity) return { tokenId, ...identity, traits: attributes };
    }
    return { tokenId, ...localIdentity(tokenId, attributes), traits: attributes };
}

/** Name and type from the TypeScript generator (an untouched canvas: both are band-independent). */
export function localIdentity(tokenId: number, attributes: Record<string, string>): { name: string; type: string } {
    const persona = generatePersona(
        BigInt(tokenId),
        { attributes },
        { customized: false, level: 1, actionPoints: 0, transformationCount: 0 },
        null,
        [],
    );
    return { name: persona.name, type: persona.type };
}

// ── On-chain source ─────────────────────────────────────────────────

const identityCache = new Map<number, { name: string; type: string }>();

async function chainIdentity(tokenId: number): Promise<{ name: string; type: string } | null> {
    const cached = identityCache.get(tokenId);
    if (cached) return cached;
    try {
        const [name, type] = await publicClient.readContract({
            address: PERSONA_ADDRESS!,
            abi: PERSONA_ABI,
            functionName: "identityOf",
            args: [BigInt(tokenId)],
        });
        const identity = { name, type };
        identityCache.set(tokenId, identity);
        return identity;
    } catch (err) {
        noteChainFailure("identityOf", tokenId, err);
        return null;
    }
}

async function readChainPersonaJSON(tokenId: number, indexedCount: number): Promise<string> {
    return publicClient.readContract({
        address: PERSONA_ADDRESS!,
        abi: PERSONA_ABI,
        functionName: "personaJSON",
        args: [BigInt(tokenId), chainTransformationCount(indexedCount)],
    });
}

/** The chain writes the API's key order, so parsing keeps the response bytes identical. */
function parseChainPersona(json: string): Persona {
    const persona = JSON.parse(json) as Persona;
    if (typeof persona?.name !== "string" || typeof persona.systemPrompt !== "string") {
        throw new Error("NormiesPersona returned an unexpected persona shape");
    }
    return persona;
}

let lastFailureLog = 0;
function noteChainFailure(call: string, tokenId: number, err: unknown): void {
    shadowStats.chainErrors++;
    const now = Date.now();
    if (now - lastFailureLog < 60_000) return;
    lastFailureLog = now;
    const message = err instanceof Error ? err.message.split("\n")[0] : String(err);
    console.warn(`[persona] NormiesPersona.${call}(${tokenId}) failed, served local: ${message}`);
}

// ── Shadow mode ─────────────────────────────────────────────────────

const SHADOW_MAX_IN_FLIGHT = 4;
let shadowInFlight = 0;
// burnedDiffers: burned tokens whose old V1 canvas edit the chain still counts (NormiesCanvasStorageV2.isTransformed
// falls back to the V1 overlay) while the indexer reset them to untouched. Expected, and the chain's answer is kept,
// so they are counted apart from real mismatches.
const shadowStats = { compared: 0, matched: 0, mismatched: 0, burnedDiffers: 0, skipped: 0, chainErrors: 0 };

/** Counters since start: how shadow comparisons and chain reads have gone. */
export function personaSourceStats() {
    return { source: PERSONA_SOURCE, address: PERSONA_ADDRESS ?? null, ...shadowStats };
}

function shadowCompare(tokenId: number, indexedCount: number, local: Persona): void {
    if (shadowInFlight >= SHADOW_MAX_IN_FLIGHT) {
        shadowStats.skipped++;
        return;
    }
    shadowInFlight++;
    const expected = JSON.stringify(local);
    readChainPersonaJSON(tokenId, indexedCount)
        .then(async (actual) => {
            shadowStats.compared++;
            if (actual === expected) {
                shadowStats.matched++;
                return;
            }
            const burned = await getBurnedToken(tokenId).then((rows) => rows.length > 0, () => false);
            if (burned) {
                shadowStats.burnedDiffers++;
                return;
            }
            shadowStats.mismatched++;
            let at = 0;
            while (at < actual.length && actual[at] === expected[at]) at++;
            // A canvas action between the two reads also lands here; a team override always does.
            console.warn(
                `[persona] shadow mismatch #${tokenId} at byte ${at}: local ${JSON.stringify(expected.slice(at, at + 60))}` +
                    ` chain ${JSON.stringify(actual.slice(at, at + 60))}`,
            );
        })
        .catch((err) => noteChainFailure("personaJSON", tokenId, err))
        .finally(() => {
            shadowInFlight--;
        });
}

export { type Persona } from "../lib/persona.js";
