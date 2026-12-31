import { createHash, timingSafeEqual } from "node:crypto";
import { MAX_STREAMS_PER_CLIENT, listingEventStream, streamsFull } from "../lib/listing-stream.js";
import { clientAddress } from "../lib/rate-policy.js";
import { Hono } from "hono";
import { parseTokenId } from "../lib/validation.js";
import { getRarityLegendaryConfig, putRarityLegendaryConfig } from "../services/ponder-data.js";
import { getPixelBalance } from "../services/pixel-market-data.js";
import { PIXEL_MARKET_ENABLED } from "../config.js";
import {
    historicalBlockError,
    getHistoricalRarityHolder,
    getHistoricalRarityNormie,
    getHistoricalRarityStats,
    getHistoricalRarityTraits,
    getHistoricalRecursiveBurnHolders,
    getRarityHolder,
    getRarityNormie,
    getRarityPersona,
    getRarityStats,
    getRarityTraits,
    getRecursiveBurnHolders,
    hasTooManyTraitFilters,
    listHistoricalRarityNormies,
    listRarityNormies,
    MAX_TRAIT_FILTERS,
    refreshRarityNormie,
} from "../services/rarity-data.js";
import { subscribeListingEvents } from "../services/rarity-listings.js";

const TOTAL_SUPPLY = 10_000;
const ADMIN_KEY = process.env.ADMIN_KEY || process.env.RARITY_ADMIN_KEY || "";
const TOO_MANY_FILTERS = `Too many trait_ filters (max ${MAX_TRAIT_FILTERS})`;

type LegendaryStore = {
    current: Array<{ id: number; artist: string }>;
    upcoming: Array<{ id: number; artist: string }>;
};

const rarity = new Hono();

rarity.get("/docs", (c) => c.json({
    base: "/rarity",
    endpoints: [
        "GET /stats",
        "GET /normies",
        "GET /normie/:id",
        "POST /normie/:id/refresh",
        "GET /normie/:id/persona",
        "GET /traits",
        "GET /holder/:address",
        "GET /recursive-burn-holders",
        "GET /historical/:blockNumber/stats",
        "GET /historical/:blockNumber/normies",
        "GET /historical/:blockNumber/normie/:id",
        "GET /historical/:blockNumber/traits",
        "GET /historical/:blockNumber/holder/:address",
        "GET /historical/:blockNumber/recursive-burn-holders",
        "GET /legendary",
        "PUT /admin/legendary",
        "SSE /listings/stream",
    ],
}));

// A blockNumber that is not a number is left to the routes below.
rarity.use("/historical/:blockNumber/*", async (c, next) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    const refused = "error" in blockNumber ? null : await historicalBlockError(blockNumber.value);
    if (!refused) return next();
    if (refused.status === 503) c.header("Retry-After", "10");
    return c.json({ error: refused.error }, refused.status);
});

rarity.get("/normies", async (c) => {
    const params = new URL(c.req.url).searchParams;
    if (hasTooManyTraitFilters(params)) return c.json({ error: TOO_MANY_FILTERS }, 400);
    return c.json(await listRarityNormies(params));
});

rarity.get("/historical/:blockNumber/normies", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);
    const params = new URL(c.req.url).searchParams;
    if (hasTooManyTraitFilters(params)) return c.json({ error: TOO_MANY_FILTERS }, 400);
    return c.json(await listHistoricalRarityNormies(blockNumber.value, params));
});

rarity.get("/normie/:id", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);
    const out = await getRarityNormie(result.tokenId);
    return c.json(out.body, out.status);
});

rarity.get("/historical/:blockNumber/normie/:id", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);
    const out = await getHistoricalRarityNormie(blockNumber.value, result.tokenId);
    return c.json(out.body, out.status);
});

rarity.post("/normie/:id/refresh", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);
    const out = await refreshRarityNormie(result.tokenId);
    return c.json(out.body, out.status);
});

rarity.get("/normie/:id/persona", async (c) => {
    const result = parseTokenId(c.req.param("id"));
    if ("error" in result) return c.json({ error: result.error }, 400);
    const out = await getRarityPersona(result.tokenId);
    return c.json(out.body, out.status);
});

rarity.get("/traits", async (c) => c.json(await getRarityTraits()));

rarity.get("/historical/:blockNumber/traits", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);
    return c.json(await getHistoricalRarityTraits(blockNumber.value));
});

rarity.get("/stats", async (c) => c.json(await getRarityStats()));

rarity.get("/historical/:blockNumber/stats", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);
    return c.json(await getHistoricalRarityStats(blockNumber.value));
});

rarity.get("/holder/:address", async (c) => {
    const raw = c.req.param("address").trim();
    if (!raw) return c.json({ error: "Address required" }, 400);

    const resolved = await resolveHolder(raw);
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);

    const body = await getRarityHolder(resolved.address);
    // Wallet pixel balance from the Pixel Market ledger (null until the stack is live).
    const pixels = PIXEL_MARKET_ENABLED
        ? await getPixelBalance(resolved.address).then((b) => b.balance).catch(() => null)
        : null;
    return c.json({ ...body, pixelBalance: pixels, ens: resolved.ens });
});

rarity.get("/historical/:blockNumber/holder/:address", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);

    const raw = c.req.param("address").trim();
    if (!raw) return c.json({ error: "Address required" }, 400);

    const resolved = await resolveHolder(raw);
    if ("error" in resolved) return c.json({ error: resolved.error }, resolved.status);

    const body = await getHistoricalRarityHolder(blockNumber.value, resolved.address);
    return c.json({ ...body, ens: resolved.ens });
});

rarity.get("/recursive-burn-holders", async (c) => {
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const wallet = c.req.query("wallet")?.trim();
    return c.json(await getRecursiveBurnHolders(limit, wallet));
});

rarity.get("/historical/:blockNumber/recursive-burn-holders", async (c) => {
    const blockNumber = parseBlockNumber(c.req.param("blockNumber"));
    if ("error" in blockNumber) return c.json({ error: blockNumber.error }, 400);
    const limit = Math.min(200, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const wallet = c.req.query("wallet")?.trim();
    return c.json(await getHistoricalRecursiveBurnHolders(blockNumber.value, limit, wallet));
});

rarity.get("/listings/stream", (c) => {
    const headers = {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        "X-Accel-Buffering": "no",
        "Access-Control-Allow-Origin": "*",
    };
    // Hono answers HEAD with this route and drops the body: do not open a stream nobody reads.
    if (c.req.raw.method === "HEAD") return new Response(null, { status: 200, headers });

    const client = clientAddress((name) => c.req.header(name));
    const full = streamsFull(client);
    if (full) c.header("Retry-After", "30");
    if (full === "client") return c.json({ error: `Too many open streams (max ${MAX_STREAMS_PER_CLIENT})` }, 429);
    if (full === "server") return c.json({ error: "No free stream right now. Try again later." }, 503);

    return new Response(listingEventStream(c.req.raw.signal, subscribeListingEvents, client), { status: 200, headers });
});

rarity.get("/legendary", async (c) => c.json(await getRarityLegendaryConfig()));

rarity.put("/admin/legendary", async (c) => {
    if (!ADMIN_KEY) return c.json({ error: "Admin disabled" }, 403);
    if (!isAdminKey(c.req.header("x-admin-key"))) return c.json({ error: "Invalid admin key" }, 401);

    const body = await c.req.json().catch(() => null) as Partial<LegendaryStore> | null;
    if (!body || !Array.isArray(body.current) || !Array.isArray(body.upcoming)) {
        return c.json({ error: "Body must include current[] and upcoming[] arrays" }, 400);
    }

    const legendaryStore = normalizeLegendary(body);
    return c.json(await putRarityLegendaryConfig({
        ...legendaryStore,
        updatedBy: "api-server",
    }));
});

/** Hashed first, so that both sides have the length timingSafeEqual needs. */
function isAdminKey(given: string | undefined): boolean {
    const hash = (value: string) => createHash("sha256").update(value).digest();
    return given !== undefined && timingSafeEqual(hash(given), hash(ADMIN_KEY));
}

function parseBlockNumber(raw: string): { value: bigint } | { error: string } {
    if (!/^\d+$/.test(raw)) return { error: "Invalid blockNumber" };
    const value = BigInt(raw);
    if (value < 0n) return { error: "Invalid blockNumber" };
    return { value };
}

async function resolveHolder(raw: string): Promise<{ address: string; ens: string | null } | { error: string; status: 400 | 404 | 502 }> {
    if (raw.endsWith(".eth")) {
        const res = await fetch(`https://api.ensideas.com/ens/resolve/${encodeURIComponent(raw)}`, {
            signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        const data = res?.ok ? await res.json().catch(() => null) as { address?: string } | null : null;
        // Not a 404: that would be cached as "no such name".
        if (!data) return { error: "ENS resolution failed", status: 502 };
        if (!data.address) return { error: "ENS name not found", status: 404 };
        return { address: data.address.toLowerCase(), ens: raw };
    }

    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
        return { error: "Invalid Ethereum address", status: 400 };
    }
    return { address: raw.toLowerCase(), ens: null };
}

function normalizeLegendary(data: Partial<LegendaryStore>): LegendaryStore {
    const cleanItem = (item: unknown): { id: number; artist: string } | null => {
        if (!item || typeof item !== "object") return null;
        const record = item as Record<string, unknown>;
        const id = Number.parseInt(String(record.id), 10);
        if (!Number.isInteger(id) || id < 0 || id >= TOTAL_SUPPLY) return null;
        return { id, artist: String(record.artist ?? "").trim().slice(0, 60) };
    };
    const dedupe = (items: Array<{ id: number; artist: string } | null>) => {
        const seen = new Set<number>();
        return items.filter((item): item is { id: number; artist: string } => {
            if (!item || seen.has(item.id)) return false;
            seen.add(item.id);
            return true;
        });
    };

    const current = dedupe((data.current ?? []).map(cleanItem));
    const currentIds = new Set(current.map((item) => item.id));
    const upcoming = dedupe((data.upcoming ?? []).map(cleanItem)).filter((item) => !currentIds.has(item.id));
    return { current, upcoming };
}

export { rarity };
