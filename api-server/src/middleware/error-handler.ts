import type { ErrorHandler } from "hono";

export const errorHandler: ErrorHandler = (err, c) => {
    console.error(`[ERROR] ${c.req.method} ${c.req.path}:`, err);

    const message = err instanceof Error ? err.message : "Internal server error";

    if (
        message.includes("TokenDataNotSet") ||
        message.includes("TokenNotTransformed") ||
        message.includes("not a zombie")
    ) {
        return c.json({ error: "Token not found or data not set" }, 404);
    }

    // The indexer saying "not found" is a 404 for the caller too, not a broken server.
    if (message.startsWith("Ponder API 404")) {
        return c.json({ error: "Not found" }, 404);
    }

    // What the indexer said is in the log above; the caller only needs to know it is not their request.
    if (message.startsWith("Ponder API")) {
        return c.json({ error: "Indexer unavailable" }, 502);
    }

    return c.json({ error: "Internal server error" }, 500);
};
