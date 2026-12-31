import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import type { EpochFile } from "./build.js";

/**
 * Where epoch files are written. REVSHARE_DIR/epochs is public: it is what the web server and the API serve, and what
 * holders claim with. A build belongs in REVSHARE_DIR/work until every check has passed.
 */
export const REVSHARE_DIR = process.env.REVSHARE_DIR ?? "data/revshare";

export const epochFilePath = (epochId: string | bigint) => join(REVSHARE_DIR, "epochs", `${epochId}.json`);

const contents = (epoch: EpochFile) => `${JSON.stringify(epoch, null, 2)}\n`;

/** Saves a build that has not been checked yet. A dry run gets its own name, so it never touches a real run's file. */
export function writeWorkFile(epoch: EpochFile, dryRun = false): string {
    mkdirSync(join(REVSHARE_DIR, "work"), { recursive: true });
    const path = join(REVSHARE_DIR, "work", `${epoch.epochId}${dryRun ? ".dry-run" : ""}.json`);
    writeFileSync(path, contents(epoch));
    return path;
}

/** Makes an epoch's payout table the public one, in one step: a reader sees the old file or the whole new one. */
export function publishEpochFile(epoch: EpochFile): string {
    const path = epochFilePath(epoch.epochId);
    mkdirSync(join(REVSHARE_DIR, "epochs"), { recursive: true });
    writeFileSync(`${path}.tmp`, contents(epoch));
    renameSync(`${path}.tmp`, path);
    rmSync(join(REVSHARE_DIR, "work", `${epoch.epochId}.json`), { force: true });
    return path;
}

/**
 * Keeps other processes from changing REVSHARE_DIR until this one ends. The lock is an abstract Unix socket, which the
 * kernel closes with the process however it ends, so a run that was killed never blocks the next one. Linux only,
 * like the server.
 */
export async function lockRevshareDir(): Promise<void> {
    if (process.platform !== "linux") return;
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((ok, fail) => {
        server.once("error", (err: NodeJS.ErrnoException) =>
            fail(err.code === "EADDRINUSE" ? new Error(`another revshare command is working in ${REVSHARE_DIR}; run this one when it has finished`) : err),
        );
        server.listen(`\0normies-revshare:${resolve(REVSHARE_DIR)}`, ok);
    });
    server.unref();
}
