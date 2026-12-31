import type { EpochFile } from "./build.js";
import { epochMismatches } from "./guards.js";

/**
 * Where epoch files live for everyone to read. The job writes each file to REVSHARE_DIR/epochs on the indexer host,
 * Caddy serves that folder there at /revshare-epochs/ (behind the same Cloudflare rule as the indexer), and the API
 * fetches it with the indexer secret and serves it publicly at REVSHARE_PUBLIC_URL/<id>.json. That public URL is the
 * on-chain dataURI, so holders, the site and anyone verifying an epoch read the same file.
 */
export const DEFAULT_PUBLIC_URL = "https://api.normies.art/revshare/files";

export function publicBase(): string {
    return (process.env.REVSHARE_PUBLIC_URL?.trim() || DEFAULT_PUBLIC_URL).replace(/\/$/, "");
}

/** The public URL of an epoch file, which is also the dataURI posted on chain. */
export const epochUrl = (epochId: string | bigint) => `${publicBase()}/${epochId}.json`;

function isEpoch(read: EpochFile, epoch: EpochFile): boolean {
    try {
        return epochMismatches(epoch, read).length === 0;
    } catch {
        return false; // not an epoch file at all
    }
}

/**
 * Reads the file back through its public URL and checks it is this epoch, leaf by leaf. Posting waits on this, so a
 * root never goes on chain without a readable payout table behind it.
 */
export async function confirmPublished(epoch: EpochFile): Promise<string> {
    const url = epochUrl(epoch.epochId);
    // Up to 11 minutes: the API keeps a found file for 10, so an older one with this id can still be there.
    for (let attempt = 0; attempt <= 66; attempt++) {
        if (attempt === 1) console.log(`${url} does not serve this epoch yet; trying for up to 11 minutes`);
        if (attempt > 0) await new Promise((r) => setTimeout(r, 10_000));
        const res = await fetch(`${url}?check=${Date.now()}`).catch(() => null);
        if (res?.ok) {
            const read = (await res.json().catch(() => null)) as EpochFile | null;
            if (read && isEpoch(read, epoch)) return url;
        }
    }
    throw new Error(`${url} does not serve epoch ${epoch.epochId} (root ${epoch.root}); check REVSHARE_DIR, the web server's /revshare-epochs/ path and the API`);
}
