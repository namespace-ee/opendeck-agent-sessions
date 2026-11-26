#!/bin/bash
# End-to-end check inside a sandbox: installer hooks -> one bg session -> watcher output.
# Hooks go into a throwaway settings file passed with --settings, never the real user settings.
# Usage (from a trusted workspace dir): watcher/test/e2e-local.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); OUT=$T/watch.out
export DECK_REFRESH=600   # FIFO: the real default path, as hooks of daemon-started sessions use it
cleanup() { [ -n "${WP:-}" ] && kill "$WP" 2>/dev/null; [ -n "${ID:-}" ] && { claude stop "$ID" >/dev/null 2>&1; claude rm "$ID" >/dev/null 2>&1; }; rm -rf "$T"; }
trap cleanup EXIT

FIFO=/tmp/deck-watch-$(id -u).fifo
if [ -p "$FIFO" ] && ls -l /proc/[0-9]*/fd 2>/dev/null | grep -q -- "-> $FIFO$"; then
	echo "warning: another watcher (e.g. the real plugin watching this sandbox) holds $FIFO;"
	echo "         nudges are shared between both readers, so this test may miss one (flaky)."
fi
CLAUDE_SETTINGS=$T/settings.json bash -c "$(cat "$HERE/install-hooks.sh")" install-hooks install >/dev/null
bash -c "$(cat "$HERE/deck-watch.sh")" > "$OUT" 2>&1 < <(sleep 3600) & WP=$! # stdin must stay open: EOF = plugin gone
sleep 1
cd "${DECK_E2E_CWD:-/mnt/sandbox}" # claude --bg needs a trusted workspace
ID=$(claude --bg --settings "$T/settings.json" --model haiku -n deck-e2e "Reply with the single word ok." | head -1 | awk '{print $3}')
echo "session $ID"
timeout 60 sh -c "until grep -q '\"name\":\"deck-e2e\"[^}]*\"state\":\"done\"' '$OUT'; do sleep 0.5; done" && res=pass || res=FAIL
echo "states seen: $(jq -r --arg n deck-e2e '.sessions[]? | select(.name==$n) | .state' "$OUT" | uniq | tr '\n' ' ')"
echo "watcher lines: $(wc -l < "$OUT"), heartbeat refresh was 600 s so every change came from a hook nudge"
echo "e2e: $res"
[ $res = pass ]
