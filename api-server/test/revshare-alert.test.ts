import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** deploy/revshare/alert.sh, with systemctl, journalctl and curl replaced by scripts that record what they got. */
const ALERT = fileURLToPath(new URL("../../deploy/revshare/alert.sh", import.meta.url));

let dir: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "revshare-alert-"));
    const tool = (name: string, body: string) => writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    tool("systemctl", 'case "$3" in ExecMainStatus) echo "$FAKE_STATUS";; Result) echo "$FAKE_RESULT";; *) echo invocation;; esac');
    tool("journalctl", 'echo "last line of the log"');
    tool("curl", `printf '%s\\n' "$@" > "${dir}/curl.args"`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function alert(status: string, result: string, unit = "normies-revshare") {
    const run = spawnSync("bash", [ALERT, unit], {
        encoding: "utf8",
        env: {
            PATH: `${dir}:${process.env.PATH}`,
            FAKE_STATUS: status,
            FAKE_RESULT: result,
            DISCORD_MENTION: "<@1>",
            DISCORD_WEBHOOK_URL: "http://discord.invalid/hook",
        },
    });
    expect(run.status).toBe(0);
    let args: string[] | null = null;
    try {
        args = readFileSync(join(dir, "curl.args"), "utf8").trimEnd().split("\n");
    } catch {
        // nothing was sent
    }
    const body = args && (JSON.parse(args[args.indexOf("-d") + 1]) as { content: string });
    return { title: body ? body.content.split("\n")[0] : null, args: args ?? [] };
}

describe("revshare alert.sh", () => {
    it("reports a finished run without a mention", () => {
        expect(alert("0", "success").title).toBe("Revenue share job finished. Check below whether it posted an epoch.");
    });

    it("keeps the reminder quiet when nothing is waiting", () => {
        expect(alert("0", "success", "normies-revshare-reminder").title).toBeNull();
    });

    it("reports a unit that failed without a failing process", () => {
        const title = "<@1> Revenue share job FAILED (systemd: resources). Nothing was posted after the failing step.";
        expect(alert("0", "resources").title).toBe(title);
        expect(alert("0", "resources", "normies-revshare-reminder").title).toBe(title);
        expect(alert("0", "timeout").title).toContain("FAILED (systemd: timeout)");
    });

    it("tells a failed run from one that waits for a person", () => {
        expect(alert("1", "exit-code").title).toContain("FAILED (exit code 1)");
        expect(alert("15", "timeout").title).toContain("FAILED (exit code 15)");
        expect(alert("2", "exit-code").title).toBe("<@1> Revenue share: your action is needed on the server.");
    });

    it("tries the webhook again when a send fails", () => {
        const { args } = alert("1", "exit-code");
        expect(args[args.indexOf("--retry") + 1]).toBe("5");
        expect(args).toContain("--retry-all-errors");
    });
});
