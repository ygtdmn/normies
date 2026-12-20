// "Customized" as NormiesRendererV7 decides it on-chain: the art a viewer sees
// is not the token's base art. Kept free of ponder imports so the API tests
// can exercise it directly.

export const BASE_GRID = 40;
const BASE_BYTES = 200; // 40 x 40 bits, no padding

/**
 * @param gridSize   the token's canvas side (40 unless enlarged)
 * @param baseCleared whether the base art is turned off (blank canvas)
 * @param overlay    the stored overlay, or null when none is stored
 * @param base       the 40x40 base art (original, or zombie art); only read for a blank canvas
 *
 * An enlarged canvas is always customized. On a 40x40 canvas the rendered image
 * is `(blank ? empty : base) XOR overlay`, and it is customized when that image
 * differs from the base in any pixel. Like the renderer, a 40x40 canvas ignores
 * an overlay of any length other than 200 bytes. Action points play no part.
 */
export function isCustomizedArt(
  gridSize: number,
  baseCleared: boolean,
  overlay: Uint8Array | null,
  base: Uint8Array | null,
): boolean {
  if (gridSize !== BASE_GRID) return true;
  const applied = overlay && overlay.length === BASE_BYTES ? overlay : null;

  if (!baseCleared) return applied !== null && applied.some((b) => b !== 0);

  // Blank canvas: the image is the overlay alone. Unknown base art cannot be matched.
  if (!base || base.length !== BASE_BYTES) return true;
  for (let i = 0; i < BASE_BYTES; i++) {
    if ((applied?.[i] ?? 0) !== base[i]) return true;
  }
  return false;
}
