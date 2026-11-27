#!/bin/bash
# Claude watcher end to end: one real bg session -> watcher output, then its removal.
# Every change has to reach the watcher through its file notifier (refresh is 600 s).
# Usage (from a trusted workspace dir): watcher/test/claude-e2e-local.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d); OUT=$T/watch.out
export DECK_REFRESH=600 DECK_SAFETY=600
cleanup() { [ -n "${WP:-}" ] && kill "$WP" 2>/dev/null; [ -n "${ID:-}" ] && { claude stop "$ID" >/dev/null 2>&1; claude rm "$ID" >/dev/null 2>&1; }; rm -rf "$T"; }
trap cleanup EXIT
command -v node >/dev/null || { echo "e2e: SKIP (no node: the watcher would only refresh)"; exit 0; }

DECK_AGENTS=claude bash -c "$(cat "$HERE/claude.sh" "$HERE/env.sh")" > "$OUT" 2>&1 < <(sleep 3600) & WP=$! # stdin must stay open: EOF = plugin gone
sleep 1
cd "${DECK_E2E_CWD:-/mnt/sandbox}" # claude --bg needs a trusted workspace
ID=$(claude --bg --model haiku -n deck-e2e "Reply with the single word ok." | head -1 | awk '{print $3}')
echo "session $ID"
timeout 60 sh -c "until grep -q '\"name\":\"deck-e2e\"[^}]*\"state\":\"done\"' '$OUT'; do sleep 0.5; done" && res=pass || res=FAIL
echo "states seen: $(jq -r --arg n deck-e2e '.sessions[]? | select(.name==$n) | .state' "$OUT" | uniq | tr '\n' ' ')"

ms() { date +%s%3N; }
t0=$(ms); claude stop "$ID" >/dev/null 2>&1; s=$?; t1=$(ms); claude rm "$ID" >/dev/null 2>&1; r=$?; t2=$(ms)
gone() { tail -1 "$OUT" | jq -e --arg id "$ID" '.t=="snap" and ([.sessions[].id] | index($id) | not)' >/dev/null; }
for _ in $(seq 75); do gone && break; sleep 0.2; done
gone && rm_res=pass || rm_res=FAIL
echo "stop: exit $s, $((t1 - t0)) ms; rm: exit $r, $((t2 - t1)) ms; removal shown $(( $(ms) - t2 )) ms after rm returned: $rm_res"
ID=""
echo "watcher lines: $(wc -l < "$OUT"); refresh was 600 s, so every change came from the file notifier"
[ $res = pass ] && [ $rm_res = pass ] && echo "e2e: pass" || { echo "e2e: FAIL"; exit 1; }
