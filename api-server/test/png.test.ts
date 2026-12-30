import { describe, expect, it } from "vitest";
import { Resvg } from "@resvg/resvg-js";

// Config is evaluated at import time; CI has no .env.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.PONDER_API_URL = "http://ponder.test";

const { bytesForGrid } = await import("../src/lib/bitmap.js");
const { renderPng } = await import("../src/lib/png.js");
const { renderSvg } = await import("../src/lib/svg.js");

/** What an SVG looks like at 1000 x 1000. */
const draw = (svg: string) => new Resvg(svg, { fitTo: { mode: "width", value: 1000 } }).render().pixels;

/** The same for a PNG: drawn at its own size, by a decoder that checks the whole file. */
const drawPng = (png: Buffer) =>
    draw(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">` +
            `<image width="1000" height="1000" image-rendering="optimizeSpeed" href="data:image/png;base64,${png.toString("base64")}"/></svg>`,
    );

/** Art without a pattern in it, with about `share` of the pixels on. */
function art(n: number, share: number): Uint8Array {
    let seed = n;
    return Uint8Array.from({ length: bytesForGrid(n) }, () => {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
            seed = (seed * 48271) % 2147483647;
            byte = (byte << 1) | Number(seed / 2147483647 < share);
        }
        return byte;
    });
}

describe("renderPng", () => {
    it.each([40, 50, 60, 70, 80])("is the SVG pixel for pixel on a grid of %i", (n) => {
        for (const share of [0, 0.4, 1]) {
            const bitmap = art(n, share);
            expect(drawPng(renderPng(bitmap)).equals(draw(renderSvg(bitmap))), `${share} on`).toBe(true);
        }
    });

    it("is a 1000 x 1000 PNG", () => {
        const png = renderPng(art(40, 0.4));
        expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
        expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1000, 1000]);
    });
});
