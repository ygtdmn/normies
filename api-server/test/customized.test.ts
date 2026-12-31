import { describe, expect, it } from "vitest";
import { isCustomizedArt } from "../indexer/src/lib/customized.js";

// Mirrors test/NormiesRendererV7Test.t.sol: "Customized" follows the art, not the stored overlay or action points.

function bitmap(...pixels: Array<[number, number]>): Uint8Array {
    const out = new Uint8Array(200);
    for (const [x, y] of pixels) {
        const flat = y * 40 + x;
        out[flat >> 3] |= 0x80 >> (flat & 7);
    }
    return out;
}

const original = bitmap([3, 4], [20, 20]);

describe("isCustomizedArt (NormiesRendererV7 rule)", () => {
    it("untouched is not customized", () => {
        expect(isCustomizedArt(40, false, null, original)).toBe(false);
    });

    it("a painted pixel is customized", () => {
        expect(isCustomizedArt(40, false, bitmap([0, 0]), original)).toBe(true);
    });

    it("an empty overlay is not customized (normie #9753)", () => {
        expect(isCustomizedArt(40, false, new Uint8Array(200), original)).toBe(false);
    });

    it("an enlarged canvas is customized, overlay or not", () => {
        expect(isCustomizedArt(50, false, null, original)).toBe(true);
        expect(isCustomizedArt(60, false, new Uint8Array(450), original)).toBe(true);
    });

    it("a blank canvas is customized", () => {
        expect(isCustomizedArt(40, true, null, original)).toBe(true);
        expect(isCustomizedArt(40, true, new Uint8Array(200), original)).toBe(true);
    });

    it("a blank canvas painted back to the original is not customized", () => {
        expect(isCustomizedArt(40, true, original, original)).toBe(false);
        expect(isCustomizedArt(40, true, bitmap([3, 4]), original)).toBe(true);
    });

    it("a blank canvas with unknown base art counts as customized", () => {
        expect(isCustomizedArt(40, true, original, null)).toBe(true);
    });

    it("a 40x40 canvas ignores an overlay of the wrong length, like the renderer", () => {
        const wrong = new Uint8Array(313);
        wrong[0] = 0xff;
        expect(isCustomizedArt(40, false, wrong, original)).toBe(false);
    });
});
