import { describe, expect, it } from "vitest";

// Config is evaluated at import time and needs the indexer's address; CI has no .env.
process.env.PONDER_API_URL = "http://ponder.test";
const { buildMetadata, withMetadataContract } = await import("../src/lib/metadata.js");

const traits = "0x0000000000000000" as const;
const image = new Uint8Array(200);
const address = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

describe("withMetadataContract", () => {
    it("puts metadata_contract first, as NormiesRenderer8048 does in tokenURI", () => {
        const json = withMetadataContract(buildMetadata(7, image, traits), address) as Record<string, unknown>;
        expect(Object.keys(json)[0]).toBe("metadata_contract");
        expect(json.metadata_contract).toBe(address);
        expect(Object.keys(json).slice(1)).toEqual(["name", "attributes", "image", "animation_url"]);
    });

    it("leaves the metadata untouched without an address", () => {
        const metadata = buildMetadata(7, image, traits);
        expect(withMetadataContract(metadata, undefined)).toBe(metadata);
    });
});
