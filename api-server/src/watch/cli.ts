import "dotenv/config";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createPublicClient, decodeEventLog, http, parseAbi, toEventSelector, type AbiEvent, type Hex, type Log } from "viem";
import { mainnet } from "viem/chains";
import { ADMIN_SAFE, CONTRACTS, SAFES, nameOf, severityOf, type Severity } from "./contracts.js";
import { ABI, describeCall, formatValue, safeCalls } from "./decode.js";

/**
 * Watches the Normies contracts and Safes on mainnet and posts every admin event and every Safe transaction to
 * Discord, grouped per transaction. Urgent ones (ownership, roles, writers, money routes, epochs, any Admin Safe
 * transaction, any Safe signer change) mention DISCORD_MENTION. It resumes from the last block it finished, and a
 * block is finished once Discord has taken its messages, so a restart, a crash or an outage never skips one.
 *
 * Env: RPC_URL, DISCORD_WEBHOOK_URL (not for replay); optional DISCORD_MENTION, WATCHER_STATE (/var/lib/normies-watcher/state.json),
 * WATCH_FROM_BLOCK (first start only; default the current block), CONFIRMATIONS (3), POLL_SECONDS (30),
 * CHUNK_BLOCKS (500), ADMIN_SAFE, OPERATIONS_SAFE.
 */
const RPC_URL = process.env.RPC_URL;
const WEBHOOK = process.env.DISCORD_WEBHOOK_URL;
const MENTION = process.env.DISCORD_MENTION?.trim() ?? "";
const STATE = process.env.WATCHER_STATE ?? "/var/lib/normies-watcher/state.json";
const CONFIRMATIONS = BigInt(process.env.CONFIRMATIONS ?? 3);
const POLL_MS = Number(process.env.POLL_SECONDS ?? 30) * 1000;
const CHUNK = BigInt(process.env.CHUNK_BLOCKS ?? 500);
const DOWN_ALERT_MS = 10 * 60_000;

if (!RPC_URL) throw new Error("RPC_URL is not set");
const client = createPublicClient({ chain: mainnet, transport: http(RPC_URL, { timeout: 30_000, retryCount: 2 }) });

const eventByTopic = new Map(
    (ABI as readonly AbiEvent[]).flatMap((e) => {
        const severity = e.type === "event" ? severityOf(e) : undefined;
        return severity ? [[toEventSelector(e), { name: e.name, severity }] as const] : [];
    }),
);
const topics = [...eventByTopic.keys()];
const addresses = [...Object.keys(CONTRACTS), ...Object.keys(SAFES)] as Hex[];

// ──────────────────────────────────────────────
//  Discord
// ──────────────────────────────────────────────

/** RPC errors carry the provider's URL, and its path or query holds the API key: none of that goes to Discord. */
function redactKeys(text: string): string {
    return text
        .replace(/(https?:\/\/[^\s"]*\/)[A-Za-z0-9_-]{20,}/g, "$1<redacted>")
        .replace(/([?&](?:api[-_]?key|key|token)=)[^&\s"]+/gi, "$1<redacted>");
}

/** Posts a message, or throws when Discord did not take it, so nothing counts as reported that was not. */
async function discord(content: string): Promise<void> {
    if (!WEBHOOK) throw new Error("DISCORD_WEBHOOK_URL is not set");
    for (let i = 0; i < content.length; i += 1900) {
        const chunk = content.slice(i, i + 1900);
        for (let attempt = 1; ; attempt++) {
            const res = await fetch(WEBHOOK, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ content: chunk, allowed_mentions: { parse: ["users", "roles", "everyone"] } }),
            }).catch(() => null);
            if (res?.ok) break;
            const problem = `Discord did not take a message (${res ? `HTTP ${res.status}` : "no answer"}, attempt ${attempt} of 5)`;
            if (attempt === 5) throw new Error(problem);
            console.error(problem);
            const wait = res?.status === 429 ? Number((await res.json().catch(() => ({})) as { retry_after?: number }).retry_after ?? 2) : 5;
            await new Promise((r) => setTimeout(r, Math.ceil(wait * 1000)));
        }
    }
}

// ──────────────────────────────────────────────
//  State
// ──────────────────────────────────────────────

/** The last finished block; null on a first start, and when WATCH_FROM_BLOCK can stand in for a damaged file. */
function loadState(): bigint | null {
    if (!existsSync(STATE)) return null;
    try {
        return BigInt((JSON.parse(readFileSync(STATE, "utf8")) as { lastBlock: string }).lastBlock);
    } catch {
        if (process.env.WATCH_FROM_BLOCK) return null;
        throw new Error(`${STATE} cannot be read, so the last finished block is unknown: write {"lastBlock":"<block>"} to it, or set WATCH_FROM_BLOCK`);
    }
}

function saveState(lastBlock: bigint): void {
    mkdirSync(dirname(STATE), { recursive: true });
    // Written beside it and renamed, so a stop halfway through leaves the previous file.
    writeFileSync(`${STATE}.tmp`, `${JSON.stringify({ lastBlock: lastBlock.toString(), at: new Date().toISOString() })}\n`, { flush: true });
    renameSync(`${STATE}.tmp`, STATE);
}

// ──────────────────────────────────────────────
//  One transaction, one message
// ──────────────────────────────────────────────

const MAX_EVENT_LINES = 30;

/** Said once below a transaction's events. */
const EXPLAINED: Record<string, string> = {
    OwnershipHandoverRequested:
        "Anyone can request this for their own address: it expires in 48 hours and does nothing unless the Admin Safe " +
        "signs completeOwnershipHandover for it. Never sign that for an address you did not set up yourself.",
    EpochPosted:
        "Expected only from the monthly job (the 1st, about 03:00 to 07:00 UTC, and its own message names this epoch and " +
        "transaction) or right after you ran `sudo normies revshare approve`. Anything else: treat the poster key as stolen. The " +
        "Operations Safe sends cancelEpoch(id) + pool.setPaused(true) in one batch NOW, then the Admin Safe revokes the poster role.",
};

const rolesAbi = parseAbi(["function rolesOf(address user) view returns (uint256)"]);

/** Whether a RolesUpdated left the user with the roles they had. Renouncing emits it too, for any caller. */
async function rolesUnchanged(log: Log, args: { user?: Hex; roles?: bigint }): Promise<boolean> {
    if (!args.user || log.blockNumber == null) return false;
    const before = await client
        .readContract({ address: log.address, abi: rolesAbi, functionName: "rolesOf", args: [args.user], blockNumber: BigInt(log.blockNumber) - 1n })
        .catch(() => null);
    return before !== null && before === args.roles;
}

const urgentFirst = <T extends { severity: Severity }>(list: T[]): T[] => [
    ...list.filter((x) => x.severity === "urgent"),
    ...list.filter((x) => x.severity !== "urgent"),
];

async function describeTransaction(hash: Hex, logs: Log[]): Promise<{ severity: Severity; text: string }> {
    // Identical events share a line, so the size of a message does not depend on how often one repeats.
    const seen = new Map<string, { name: string; severity: Severity; count: number }>();
    const roles = new Map<string, boolean>();
    let safeExecuted: string | null = null;

    for (const log of logs) {
        let decoded: { eventName: unknown; args?: unknown } | null = null;
        try {
            decoded = decodeEventLog({ abi: ABI, data: log.data, topics: log.topics });
        } catch {
            // Watched by topic but laid out differently (another Safe version): still reported, undecoded.
        }
        const watched = eventByTopic.get(String(log.topics[0]).toLowerCase() as Hex);
        const name = decoded ? String(decoded.eventName) : (watched?.name ?? "unknown event");
        let severity = watched?.severity ?? "notice";
        let line: string;
        const emitter = log.address.toLowerCase();
        if (name === "ExecutionSuccess" || name === "ExecutionFailure") {
            safeExecuted = emitter;
            if (emitter === ADMIN_SAFE || name === "ExecutionFailure") severity = "urgent";
            line = `${name === "ExecutionSuccess" ? "executed" : "FAILED"}: ${nameOf(emitter)} transaction`;
        } else {
            const args = decoded?.args && typeof decoded.args === "object" ? Object.entries(decoded.args as unknown as Record<string, unknown>) : [];
            line = `${nameOf(emitter)}.${name}(${decoded ? args.map(([k, v]) => `${k}=${formatValue(v)}`).join(", ") : "undecoded"})`;
        }
        if (name === "RolesUpdated") {
            const key = `${emitter} ${line}`;
            if (!roles.has(key)) roles.set(key, await rolesUnchanged(log, (decoded?.args ?? {}) as { user?: Hex; roles?: bigint }));
            if (roles.get(key)) {
                severity = "notice";
                line += " (no change)";
            }
        }
        seen.set(line, { name, severity, count: (seen.get(line)?.count ?? 0) + 1 });
    }

    const found = urgentFirst([...seen].map(([line, event]) => ({ ...event, text: event.count > 1 ? `${line} x${event.count}` : line })));
    const severity = found[0]?.severity ?? "notice";
    const lines = found.slice(0, MAX_EVENT_LINES).map((event) => event.text);
    if (found.length > MAX_EVENT_LINES) lines.push(`and ${found.length - MAX_EVENT_LINES} more, see the transaction`);
    lines.push(...new Set(found.flatMap(({ name }) => EXPLAINED[name] ?? [])));

    // Name what a Safe did, call by call.
    if (safeExecuted) {
        const tx = await client.getTransaction({ hash }).catch(() => null);
        const calls = tx && tx.to?.toLowerCase() === safeExecuted ? safeCalls(tx.input) : null;
        if (calls) {
            for (const call of calls) lines.push(`  -> ${describeCall(call)}`);
            if (tx) lines.push(`  sent by signer ${tx.from}`);
        } else {
            lines.push("  (sent through another contract; open the transaction to see the calls)");
        }
    }

    const head = severity === "urgent" ? `${MENTION ? `${MENTION} ` : ""}**URGENT**` : "**Notice**";
    const block = logs[0]?.blockNumber != null ? BigInt(logs[0].blockNumber).toString() : "?";
    return {
        severity,
        text: `${head} Normies on-chain change in block ${block}\n${lines.join("\n")}\nhttps://etherscan.io/tx/${hash}`,
    };
}

/** Transactions already reported from the range being scanned, so a retry sends only what is missing. */
const reported = new Set<Hex>();

async function scan(from: bigint, to: bigint): Promise<void> {
    const logs = (await client.request({
        method: "eth_getLogs",
        params: [{ address: addresses, topics: [topics], fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
    })) as unknown as Log[];
    const byTx = new Map<Hex, Log[]>();
    for (const log of logs) {
        const parsed = { ...log, blockNumber: BigInt(log.blockNumber as unknown as string) } as Log;
        const list = byTx.get(log.transactionHash!) ?? [];
        list.push(parsed);
        byTx.set(log.transactionHash!, list);
    }
    const messages: { severity: Severity; text: string; hash: Hex }[] = [];
    for (const [hash, txLogs] of byTx) if (!reported.has(hash)) messages.push({ ...(await describeTransaction(hash, txLogs)), hash });
    for (const { hash, text } of urgentFirst(messages)) {
        console.log(text.replace(/\n/g, " | "));
        await discord(text);
        reported.add(hash);
    }
    reported.clear();
}

// ──────────────────────────────────────────────
//  Loop
// ──────────────────────────────────────────────

async function main() {
    if (!WEBHOOK) throw new Error("DISCORD_WEBHOOK_URL is not set");
    const head = await client.getBlockNumber();
    let last = loadState() ?? (process.env.WATCH_FROM_BLOCK ? BigInt(process.env.WATCH_FROM_BLOCK) - 1n : head - CONFIRMATIONS);
    saveState(last); // a first start that cannot reach Discord yet begins here again
    await discord(
        `Normies watcher started: ${Object.keys(CONTRACTS).length} contracts and ${Object.keys(SAFES).length} Safes, resuming after block ${last}.`,
    );
    let failingSince: number | null = null;
    let downAlerted = false;

    for (;;) {
        try {
            const target = (await client.getBlockNumber()) - CONFIRMATIONS;
            while (last < target) {
                const to = last + CHUNK < target ? last + CHUNK : target;
                await scan(last + 1n, to);
                last = to;
                saveState(last);
            }
            if (downAlerted) await discord(`Normies watcher recovered and caught up to block ${last}.`);
            failingSince = null;
            downAlerted = false;
        } catch (err) {
            console.error(err);
            failingSince ??= Date.now();
            if (!downAlerted && Date.now() - failingSince > DOWN_ALERT_MS) {
                try {
                    await discord(
                        `${MENTION ? `${MENTION} ` : ""}**Normies watcher is blind**: it has failed for 10 minutes (stuck after block ${last}). ` +
                            `Last error: ${redactKeys(String((err as Error)?.message ?? err)).slice(0, 300)}`,
                    );
                    downAlerted = true;
                } catch (discordErr) {
                    console.error(discordErr); // said again after the next failed poll
                }
            }
        }
        await new Promise((r) => setTimeout(r, POLL_MS));
    }
}

/** `replay <from> <to>`: print what the watcher would have posted for a past range, without Discord or state. */
async function replay(from: bigint, to: bigint) {
    for (let start = from; start <= to; start += CHUNK) {
        const end = start + CHUNK - 1n < to ? start + CHUNK - 1n : to;
        const logs = (await client.request({
            method: "eth_getLogs",
            params: [{ address: addresses, topics: [topics], fromBlock: `0x${start.toString(16)}`, toBlock: `0x${end.toString(16)}` }],
        })) as unknown as Log[];
        const byTx = new Map<Hex, Log[]>();
        for (const log of logs) byTx.set(log.transactionHash!, [...(byTx.get(log.transactionHash!) ?? []), log]);
        for (const [hash, txLogs] of byTx) console.log(`${(await describeTransaction(hash, txLogs)).text}\n`);
    }
}

if (process.argv[2] === "replay") {
    replay(BigInt(process.argv[3]), BigInt(process.argv[4])).catch((err) => {
        console.error(err);
        process.exit(1);
    });
} else main().catch(async (err) => {
    console.error(err);
    await discord(`${MENTION ? `${MENTION} ` : ""}**Normies watcher crashed** and will restart: ${redactKeys(String(err?.message ?? err)).slice(0, 300)}`).catch(() => {});
    process.exit(1);
});
