#!/bin/bash
# Discord message for the last run of a revshare unit: alert.sh <unit name without .service>
# (OnFailure= / OnSuccess= in normies-revshare.service and normies-revshare-reminder.service, which live in
# ygtdmn/normies-infra; its normies-revshare-alert@.service runs this file from the server's checkout).
# Exit code 2 from the job means "action needed": an epoch waits for approval, or a Safe proposal was written.
set -u
unit="${1:-normies-revshare}.service"
status=$(systemctl show -p ExecMainStatus --value "$unit")
# A unit can fail while its process did not (a missing settings file, a stop that timed out): the status is 0 then,
# and only Result says so.
result=$(systemctl show -p Result --value "$unit")
reason="exit code $status"
[ "$status" = 0 ] && reason="systemd: $result"
# RPC errors print the provider's URL, and its path or query holds the API key: those never reach Discord.
# Redacted before the excerpt is cut, so a cut can't leave a key without its URL in front of it.
redact='s#(https?://[^[:space:]"]*/)[A-Za-z0-9_-]{20,}#\1<redacted>#g; s#([?&](api[-_]?key|key|token)=)[^&[:space:]"]+#\1<redacted>#gI'
logs=$(journalctl -u "$unit" -n 30 --no-pager -o cat _SYSTEMD_INVOCATION_ID="$(systemctl show -p InvocationID --value "$unit")" 2>/dev/null | sed -E "$redact" | tail -c 1500)
[ -n "$logs" ] || logs=$(journalctl -u "$unit" -n 30 --no-pager -o cat 2>&1 | sed -E "$redact" | tail -c 1500)
case "$result:$status" in
    success:0)
        # The daily reminder only speaks when something is waiting.
        [ "$unit" = "normies-revshare-reminder.service" ] && exit 0
        title="Revenue share job finished. Check below whether it posted an epoch."
        ;;
    exit-code:2) title="${DISCORD_MENTION:+$DISCORD_MENTION }Revenue share: your action is needed on the server." ;;
    *) title="${DISCORD_MENTION:+$DISCORD_MENTION }Revenue share job FAILED ($reason). Nothing was posted after the failing step." ;;
esac
if [ -z "${DISCORD_WEBHOOK_URL:-}" ]; then
    echo "$title (DISCORD_WEBHOOK_URL is not set)"
    exit 0
fi
payload=$(python3 -c 'import json, sys; print(json.dumps({"content": sys.argv[1] + "\n```\n" + sys.argv[2][-1700:] + "\n```", "allowed_mentions": {"parse": ["users", "roles", "everyone"]}}))' "$title" "$logs")
curl -fsS -m 20 --retry 5 --retry-all-errors --retry-delay 10 -H "content-type: application/json" -d "$payload" "$DISCORD_WEBHOOK_URL" >/dev/null
