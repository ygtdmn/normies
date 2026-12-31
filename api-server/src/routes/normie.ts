import { createHash } from "node:crypto";
import { type Context, Hono } from "hono";
import { hexToBytes } from "viem";
import { parseTokenId } from "../lib/validation.js";
import { getTokenData, getAllTokenData, getImageData, getTraitsHex } from "../services/token-data.js";
import { getTransformData, getCanvasInfo } from "../services/canvas-data.js";
import { imageDataToPixelString } from "../lib/pixels.js";
import { decodeTraits, countPixels } from "../lib/traits.js";
import { renderSvg } from "../lib/svg.js";
import { renderPng } from "../lib/png.js";
import { buildMetadata, buildMetadataFromAttributes, withMetadataContract } from "../lib/metadata.js";
import { METADATA_CONTRACT_ADDRESS } from "../config.js";
import { computePixelDiff } from "../lib/diff.js";
import { getTokenOwner, isPonderNotFound, isPonderUnavailable } from "../services/ponder-data.js";
import {
    getActiveBaseImageData,
    getActiveImageData,
    getZombieAttributes,
    getZombieBitmap,
    getZombieConversionsForToken,
    getZombieInfo,
    warmActiveImageData,
} from "../services/zombie-data.js";
import { getLegendaryCanvasInfo } from "../services/legendary-canvas-data.js";
import type { IndexedTokenData } from "../services/ponder-data.js";

const normie = new Hono();

// ──────────────────────────────────────────────
//  Bulk original dump (always pre-transform)
// ──────────────────────────────────────────────

interface Dump {
    body: Uint8Array<ArrayBuffer>;
    etag: string;
}
/** The dumps made from a set of rows. The rows are read again every hour, and the dumps go with them. */
const dumps = new WeakMap<IndexedTokenData[], Map<string, Dump>>();

/** One token of a dump per row. A dump is megabytes, so it is made once; who still has the same one gets a 304. */
async function sendDump(c: Context, name: string, toToken: (row: IndexedTokenData) => unknown) {
    const rows = await getAllTokenData();
    let made = dumps.get(rows);
    if (!made) dumps.set(rows, (made = new Map()));
    let dump = made.get(name);
    if (!dump) {
        const body = Buffer.from(JSON.stringify({ count: rows.length, tokens: rows.map(toToken) }));
        dump = { body, etag: `"${createHash("sha256").update(body).digest("base64url")}"` };
        made.set(name, dump);
    }

    c.header("ETag", dump.etag);
    // A proxy that compresses the answer marks its tag as weak: W/"...".
    const known = c.req.header("If-None-Match")?.split(",").map((tag) => tag.trim().replace(/^W\//, ""));
    if (known?.includes(dump.etag)) return c.body(null, 304);
    return c.body(dump.body, 200, { "Content-Type": "application/json" });
}

const originalToken = (row: IndexedTokenData) => ({
    tokenId: row.tokenId,
    rawImageData: row.rawImageData,
    pixelCount: countPixels(hexToBytes(row.rawImageData)),
    traits: decodeTraits(row.traitsHex),
    blockNumber: row.blockNumber,
    timestamp: row.timestamp,
    txHash: row.txHash,
});

normie.get("/all/original", (c) => sendDump(c, "data", originalToken));

normie.get("/all/original/data", (c) => sendDump(c, "data", originalToken));

normie.get("/all/original/traits", (c) =>
    sendDump(c, "traits", (row) => ({
        tokenId: row.tokenId,
        traits: decodeTraits(row.traitsHex),
        blockNumber: row.blockNumber,
        timestamp: row.timestamp,
        txHash: row.txHash,
    })),
);

normie.get("/all/original/traits/binary", (c) =>
    sendDump(c, "traits/binary", (row) => ({
        tokenId: row.tokenId,
        traitsHex: row.traitsHex,
        blockNumber: row.blockNumber,
        timestamp: row.timestamp,
        txHash: row.txHash,
    })),
);

const originalBitmap = (row: IndexedTokenData) => ({
    tokenId: row.tokenId,
    rawImageData: row.rawImageData,
    pixelCount: countPixels(hexToBytes(row.rawImageData)),
    blockNumber: row.blockNumber,
    timestamp: row.timestamp,
    txHash: row.txHash,
});

normie.get("/all/original/pixels", (c) => sendDump(c, "pixels", originalBitmap));

normie.get("/all/original/canvas", (c) => sendDump(c, "pixels", originalBitmap));

// ──────────────────────────────────────────────
//  Ownership (Ponder indexer-backed)
// ──────────────────────────────────────────────

normie.get("/:id/owner", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const data = await getTokenOwner(result.tokenId);
    return c.json(data);
});

// ──────────────────────────────────────────────
//  Existing endpoints (now canvas-aware)
// ──────────────────────────────────────────────

normie.get("/:id/pixels", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getActiveImageData(result.tokenId);
    const pixels = imageDataToPixelString(imageData);
    return c.text(pixels);
});

normie.get("/:id/traits/binary", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const traitsHex = await getTraitsHex(result.tokenId);
    return c.text(traitsHex);
});

normie.get("/:id/traits", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const traitsHex = await getTraitsHex(result.tokenId);
    const decoded = decodeTraits(traitsHex);
    return c.json(decoded);
});

// Batch SVG fetch: GET /normie/images?ids=1,2,3 -> { images: { "1": "<svg…>", … } }
// Lets clients render a whole page of cards from a single request instead of
// one HTTP request per token (which otherwise trips the rate limiter).
// An id missing from `images` means there is no such Normie, and clients drop the art they
// had for it. So when the indexer cannot answer for an id, the whole batch is an error.
const MAX_BATCH_IMAGES = 200;

normie.get("/images", async (c) => {
    const ids = (c.req.query("ids") ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

    if (ids.length === 0) return c.json({ error: "Provide ids, e.g. ?ids=1,2,3" }, 400);
    if (ids.length > MAX_BATCH_IMAGES) return c.json({ error: `Too many ids (max ${MAX_BATCH_IMAGES})` }, 400);

    const tokenIds = new Set<number>();
    for (const id of ids) {
        const result = parseTokenId(id);
        if ("tokenId" in result) tokenIds.add(result.tokenId);
    }

    await warmActiveImageData([...tokenIds]);
    const images: Record<string, string> = {};
    await Promise.all([...tokenIds].map(async (tokenId) => {
        try {
            images[tokenId] = renderSvg(await getActiveImageData(tokenId));
        } catch (err) {
            if (isPonderUnavailable(err)) throw err;
            if (!isPonderNotFound(err)) console.error(`[ERROR] image of #${tokenId}:`, err);
        }
    }));

    return c.json({ images });
});

normie.get("/:id/image.svg", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getActiveImageData(result.tokenId);
    const svg = renderSvg(imageData);
    return c.body(svg, 200, { "Content-Type": "image/svg+xml" });
});

normie.get("/:id/image.png", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getActiveImageData(result.tokenId);
    const png = renderPng(imageData);
    return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
});

normie.get("/:id/metadata", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const [imageData, zombieInfo, canvasInfo, legendaryCanvasInfo] = await Promise.all([
        getActiveImageData(result.tokenId),
        getZombieInfo(result.tokenId),
        getCanvasInfo(result.tokenId),
        getLegendaryCanvasInfo(result.tokenId),
    ]);
    const metadataCanvasInfo = {
        ...canvasInfo,
        legendaryCanvasArtist: legendaryCanvasInfo.artistName,
    };

    if (zombieInfo.isZombie) {
        const attributes = await getZombieAttributes(result.tokenId);
        const metadata = buildMetadataFromAttributes(
            result.tokenId,
            imageData,
            attributes,
            metadataCanvasInfo,
            countPixels(imageData)
        );
        return c.json(withMetadataContract(metadata, METADATA_CONTRACT_ADDRESS));
    }

    const { imageData: originalImageData, traitsHex } = await getTokenData(result.tokenId);
    const originalPixelCount = countPixels(originalImageData);
    const metadata = buildMetadata(
        result.tokenId,
        imageData,
        traitsHex,
        { ...metadataCanvasInfo, originalPixelCount }
    );
    return c.json(withMetadataContract(metadata, METADATA_CONTRACT_ADDRESS));
});

normie.get("/:id/legendary-canvas", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    return c.json(await getLegendaryCanvasInfo(result.tokenId));
});

// ──────────────────────────────────────────────
//  Original endpoints (always pre-transform)
// ──────────────────────────────────────────────

normie.get("/:id/original/pixels", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getImageData(result.tokenId);
    const pixels = imageDataToPixelString(imageData);
    return c.text(pixels);
});

normie.get("/:id/original/image.svg", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getImageData(result.tokenId);
    const svg = renderSvg(imageData);
    return c.body(svg, 200, { "Content-Type": "image/svg+xml" });
});

normie.get("/:id/original/image.png", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const imageData = await getImageData(result.tokenId);
    const png = renderPng(imageData);
    return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
});

// ──────────────────────────────────────────────
//  Zombie endpoints (token-scoped aliases)
// ──────────────────────────────────────────────

normie.get("/:id/zombie", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    return c.json({
        info: await getZombieInfo(result.tokenId),
        conversions: await getZombieConversionsForToken(result.tokenId),
    });
});

normie.get("/:id/zombie/attributes", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    return c.json({ attributes: await getZombieAttributes(result.tokenId) });
});

normie.get("/:id/zombie/pixels", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const pixels = imageDataToPixelString(await getZombieBitmap(result.tokenId));
    return c.text(pixels);
});

normie.get("/:id/zombie/image.svg", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const svg = renderSvg(await getZombieBitmap(result.tokenId));
    return c.body(svg, 200, { "Content-Type": "image/svg+xml" });
});

normie.get("/:id/zombie/image.png", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const png = renderPng(await getZombieBitmap(result.tokenId));
    return new Response(png, { status: 200, headers: { "Content-Type": "image/png" } });
});

// ──────────────────────────────────────────────
//  Canvas endpoints
// ──────────────────────────────────────────────

normie.get("/:id/canvas/pixels", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const transformData = await getTransformData(result.tokenId);
    const pixels = imageDataToPixelString(transformData);
    return c.text(pixels);
});

normie.get("/:id/canvas/diff", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const [base, transform] = await Promise.all([
        getActiveBaseImageData(result.tokenId),
        getTransformData(result.tokenId),
    ]);
    const diff = computePixelDiff(base, transform);
    return c.json(diff);
});

normie.get("/:id/canvas/info", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);

    const info = await getCanvasInfo(result.tokenId);
    return c.json(info);
});

export { normie };
