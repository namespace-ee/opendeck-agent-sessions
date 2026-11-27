#!/bin/bash
# The watcher reads `claude agents` when, and only when, a file it is built from changes in a way that
# matters. A throwaway CLAUDE_CONFIG_DIR stands in for ~/.claude; a counting fake claude for claude.
# Needs node. Usage: watcher/test/claude-notify.test.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
command -v node >/dev/null || { echo "notify: SKIP (no node)"; exit 0; }
T=$(mktemp -d); C=$T/claude-dir; OUT=$T/out; CALLS=$T/calls
mkdir -p "$C/jobs" "$C/sessions" "$C/daemon" "$T/bin"
cat > "$T/bin/claude" <<EOF
#!/bin/bash
echo x >> "$CALLS"; cat "$T/agents.json"
EOF
chmod +x "$T/bin/claude"
cleanup() { [ -n "${WP:-}" ] && kill "$WP" 2>/dev/null; [ -n "${SP:-}" ] && kill "$SP" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }
put() { printf '%s' "$2" > "$1.tmp.$$"; mv "$1.tmp.$$" "$1"; } # atomic, like Claude Code
calls() { [ -f "$CALLS" ] && wc -l < "$CALLS" | tr -d ' ' || echo 0; }
snaps() { grep -c '"t":"snap"' "$OUT"; }
agents() { echo "[{\"id\":\"j1\",\"sessionId\":\"j1-uuid\",\"name\":\"n\",\"startedAt\":1,\"state\":\"$1\",\"status\":\"$2\",\"kind\":\"background\"}]" > "$T/agents.json"; }
settle() { sleep 0.8; }

agents working busy
put "$C/sessions/100.json" '{"pid":100,"kind":"bg","jobId":"j1","name":"n","status":"busy","updatedAt":1}'
mkdir "$C/jobs/j1"; put "$C/jobs/j1/state.json" '{"state":"working","tokens":1,"updatedAt":1}'
put "$C/daemon/roster.json" '{"workers":{"j1":{}},"updatedAt":1}'

mkfifo "$T/stdin"; sleep 3600 > "$T/stdin" & SP=$! # the plugin's pipe; killing SP = plugin gone
PATH="$T/bin:$PATH" CLAUDE_CONFIG_DIR=$C DECK_REFRESH=600 DECK_AGENTS=claude bash -c "$(cat "$HERE/claude.sh" "$HERE/env.sh")" > "$OUT" 2>&1 < "$T/stdin" & WP=$!
for _ in $(seq 50); do [ "$(snaps)" -ge 1 ] && break; sleep 0.1; done
settle
check "first snapshot at start" "$(snaps)" 1
base=$(calls)

put "$C/sessions/100.json" '{"pid":100,"kind":"bg","jobId":"j1","name":"n","status":"busy","updatedAt":2}'
put "$C/jobs/j1/state.json" '{"state":"working","tokens":99,"updatedAt":2}'
put "$C/daemon/roster.json" '{"workers":{"j1":{}},"updatedAt":2}'
echo '{"x":1}' >> "$C/jobs/j1/timeline.jsonl"; touch "$C/sessions/100.abc.key" "$C/jobs/.draft-1"
settle
check "churn (timestamps, tokens, timeline, drafts) reads nothing" "$(calls)" "$base"

agents done idle
put "$C/sessions/100.json" '{"pid":100,"kind":"bg","jobId":"j1","name":"n","status":"idle","updatedAt":3}'
settle
check "status change: one read" "$(calls)" $((base + 1))
check "status change: new snapshot" "$(snaps)" 2

agents blocked idle
put "$C/jobs/j1/state.json" '{"state":"blocked","tokens":100,"updatedAt":3}'
put "$C/sessions/100.json" '{"pid":100,"kind":"bg","jobId":"j1","name":"n","status":"idle","updatedAt":4}'
settle
check "state change: one read for the burst" "$(calls)" $((base + 2))

mkdir "$C/jobs/j2"; settle
put "$C/jobs/j2/state.json" '{"state":"working"}'; settle
check "new job dir: read once its state appears" "$(calls)" $((base + 3))

echo '[]' > "$T/agents.json"
rm -rf "$C/jobs/j1"; settle
check "job removed (ctrl+x): read" "$(calls)" $((base + 4))
check "job removed: empty snapshot" "$(tail -1 "$OUT" | jq -c .sessions)" "[]"

put "$C/daemon/roster.json" '{"workers":{},"updatedAt":5}'; settle
check "roster change (kill): read" "$(calls)" $((base + 5))

rm "$C/sessions/100.json"; settle
check "session file gone: read" "$(calls)" $((base + 6))

put "$C/sessions/101.json" 'not json yet'; settle
check "unparseable file: read (assume changed)" "$(calls)" $((base + 7))

np=$(pgrep -f "node -e .*$C" | head -1)
kill "$SP"; SP=""
for _ in $(seq 30); do kill -0 "$WP" 2>/dev/null || break; sleep 0.1; done
check "plugin gone: watcher exits" "$(kill -0 "$WP" 2>/dev/null && echo running || echo gone)" gone
sleep 0.3
check "plugin gone: notifier exits" "$([ -n "$np" ] && kill -0 "$np" 2>/dev/null && echo running || echo gone)" gone
WP=""

# Starts before ~/.claude exists (fresh sandbox): picks it up when it appears.
rm -rf "$C"; : > "$CALLS"; : > "$OUT"; agents working busy
sleep 3600 > "$T/stdin" & SP=$!
PATH="$T/bin:$PATH" CLAUDE_CONFIG_DIR=$C DECK_REFRESH=600 DECK_AGENTS=claude bash -c "$(cat "$HERE/claude.sh" "$HERE/env.sh")" > "$OUT" 2>&1 < "$T/stdin" & WP=$!
settle
mkdir -p "$C/sessions"; settle
put "$C/sessions/100.json" '{"kind":"bg","status":"busy"}'; settle
check "config dir created later: still notified" "$(calls)" 2

# Uninstalled, then installed again (or installed after the watcher started): its sessions are reported again.
# A watcher with only the fake claude to find (HOME has no ~/.local/bin/claude, PATH no other claude).
kill "$SP" 2>/dev/null; for _ in $(seq 30); do kill -0 "$WP" 2>/dev/null || break; sleep 0.1; done
: > "$OUT"; sleep 3600 > "$T/stdin" & SP=$!
HOME=$T PATH="$T/bin:/usr/bin:/bin" CLAUDE_CONFIG_DIR=$C DECK_REFRESH=600 DECK_AGENTS=claude bash -c "$(cat "$HERE/claude.sh" "$HERE/env.sh")" > "$OUT" 2>&1 < "$T/stdin" & WP=$!
settle
mv "$T/bin/claude" "$T/claude.off"; sleep 2.5
check "claude gone: absent" "$(grep '"t":"agents"' "$OUT" | tail -1)" '{"t":"agents","states":{"claude":"absent"}}'
snaps_before=$(snaps)
mv "$T/claude.off" "$T/bin/claude"; sleep 2.5
check "claude back: up" "$(grep '"t":"agents"' "$OUT" | tail -1)" '{"t":"agents","states":{"claude":"up"}}'
check "claude back: its unchanged sessions reported again" "$(( $(snaps) - snaps_before ))" 1

[ $fail = 0 ] && echo "notify: pass" || { echo "notify: FAIL"; exit 1; }
