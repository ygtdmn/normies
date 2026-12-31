import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const helper = (name: string) => fileURLToPath(new URL(`./test/helpers/${name}`, import.meta.url));

export default defineConfig({
    resolve: {
        // The indexer's packages are not installed here; tests that run its code get these stand-ins instead.
        alias: [
            { find: /^ponder$/, replacement: helper("ponder.ts") },
            { find: /^pg$/, replacement: helper("pg.ts") },
        ],
    },
});
