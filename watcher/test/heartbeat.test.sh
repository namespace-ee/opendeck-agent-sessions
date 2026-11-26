#!/bin/bash
# A busy sandbox (hooks nudge constantly, state unchanged) must still get heartbeats every REFRESH,
# or the plugin takes the watcher for hung and restarts it (sandbox shown offline meanwhile).
# Uses the fake claude (dev/fake/claude); no real sessions.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
FAKE=$(cd "$HERE/../dev/fake" && pwd)
T=$(mktemp -d); OUT=$T/out
cleanup() { [ -n "${WP:-}" ] && kill "$WP" 2>/dev/null; [ -n "${NP:-}" ] && kill "$NP" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
echo '[{"id":"s1","sessionId":"s1-uuid","name":"busy","startedAt":1,"state":"working","status":"busy","kind":"background"}]' > "$T/agents.json"
export DECK_FIFO=$T/fifo DECK_REFRESH=2 DECK_DEBOUNCE=0.05 DECK_FOLLOWUP=0.1 DECK_FAKE_AGENTS=$T/agents.json PATH="$FAKE:$PATH"

bash -c "$(cat "$HERE/deck-watch.sh")" > "$OUT" 2>&1 < <(sleep 60) & WP=$!
for _ in $(seq 50); do [ -p "$T/fifo" ] && break; sleep 0.1; done
# nudge every 0.5 s for 7 s, like hooks of a working agent
( for _ in $(seq 14); do printf '\n' > "$T/fifo"; sleep 0.5; done ) & NP=$!
wait $NP; NP=""
hb=$(grep -c '"t":"hb"' "$OUT"); snaps=$(grep -c '"t":"snap"' "$OUT")
echo "in 7 s of constant nudges (refresh 2 s): $hb heartbeat(s), $snaps snapshot(s)"
if [ "$hb" -ge 2 ]; then echo "heartbeat: pass"; else echo "heartbeat: FAIL (busy sandbox looks hung)"; exit 1; fi
