export function parseTokenId(idParam: string): { tokenId: number } | { error: string } {
    // Digits only: Number() would also read "" as 0 and accept 1e3, 0x10 and 5.0.
    if (!/^\d{1,4}$/.test(idParam)) {
        return { error: `Invalid token ID: "${idParam}". Must be an integer 0-9999.` };
    }
    return { tokenId: Number(idParam) };
}

export function isAddress(value: string): boolean {
    return /^0x[0-9a-fA-F]{40}$/.test(value);
}

/**
 * A whole-number query parameter that never turns into a 500: missing, empty, non-numeric or
 * non-finite values fall back to the default; anything else is floored and clamped.
 */
export function queryInt(raw: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
    const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(Math.max(Math.floor(n), min), max);
}
