import { timingSafeEqual } from "node:crypto";
import type { Context, Next } from "hono";

/** Most ids a batch route takes: every Normie there is, so no wallet or page ever needs more. */
const MAX_BATCH_IDS = 10_000;

/** A batch answers for every id it is sent, so a list that is too long is refused, never cut short. */
export async function batchLimit(c: Context, next: Next) {
  if (c.req.method === "POST" && c.req.path.endsWith("/batch")) {
    const body = (await c.req.json().catch(() => null)) as { tokenIds?: unknown } | null;
    if (Array.isArray(body?.tokenIds) && body.tokenIds.length > MAX_BATCH_IDS) {
      return c.json({ error: `tokenIds takes at most ${MAX_BATCH_IDS} ids` }, 400);
    }
  }
  await next();
}

/**
 * For the one write route. With PONDER_API_SECRET set (the secret the API server already sends as X-Ponder-Secret) a
 * write has to carry it; without it, writes are only taken from this machine, where the reverse proxy runs.
 */
export function mayWrite(c: Context): boolean {
  const secret = process.env.PONDER_API_SECRET;
  if (secret) {
    const [expected, given] = [Buffer.from(secret), Buffer.from(c.req.header("x-ponder-secret") ?? "")];
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
  const { incoming } = (c.env ?? {}) as { incoming?: { socket?: { remoteAddress?: string } } };
  return /^(::ffff:)?127\.|^::1$/.test(incoming?.socket?.remoteAddress ?? "");
}
