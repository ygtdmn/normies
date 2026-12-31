import { crc32, deflateSync } from "node:zlib";
import { BG_COLOR, PIXEL_COLOR, PNG_OUTPUT_SIZE } from "../config.js";
import { gridSizeFromLength, isPixelOn } from "./bitmap.js";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A filter byte (0: none), then one bit per pixel: 0 is the background, 1 a pixel that is on. */
const ROW_BYTES = 1 + Math.ceil(PNG_OUTPUT_SIZE / 8);

/** The bitmap as a PNG, pixel for pixel what its SVG (lib/svg.ts) looks like at this size. */
export function renderPng(imageData: Uint8Array): Buffer {
    const n = gridSizeFromLength(imageData.length);
    // Where a row or column of the grid starts. The larger grids do not divide the output evenly.
    const start = (cell: number) => Math.round((cell * PNG_OUTPUT_SIZE) / n);

    const rows = Buffer.alloc(ROW_BYTES * PNG_OUTPUT_SIZE);
    for (let y = 0; y < n; y++) {
        const row = start(y) * ROW_BYTES;
        for (let x = 0; x < n; x++) {
            if (!isPixelOn(imageData, x, y, n)) continue;
            for (let px = start(x); px < start(x + 1); px++) rows[row + 1 + (px >> 3)] |= 0x80 >> (px & 7);
        }
        for (let line = start(y) + 1; line < start(y + 1); line++) {
            rows.copyWithin(line * ROW_BYTES, row, row + ROW_BYTES);
        }
    }

    const header = Buffer.alloc(13);
    header.writeUInt32BE(PNG_OUTPUT_SIZE, 0);
    header.writeUInt32BE(PNG_OUTPUT_SIZE, 4);
    header[8] = 1; // bits per pixel
    header[9] = 3; // colours come from the palette
    return Buffer.concat([
        SIGNATURE,
        chunk("IHDR", header),
        chunk("PLTE", Buffer.from(BG_COLOR.slice(1) + PIXEL_COLOR.slice(1), "hex")),
        chunk("IDAT", deflateSync(rows)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
}

function chunk(type: string, data: Buffer): Buffer {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "latin1");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8);
    return out;
}
