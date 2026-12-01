#!/bin/bash
# A busy sandbox (nudged constantly, state unchanged) must still get heartbeats every REFRESH,
# or the plugin takes the watcher for hung and restarts it (sandbox shown offline meanwhile).
# Uses the fake claude (dev/fake/claude); no real sessions.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
FAKE=$(cd "$HERE/../dev/fake" && pwd)
T=$(mktemp -d); OUT=$T/out
cleanup() { [ -n "${WP:-}" ] && kill "$WP" 2>/dev/null; [ -n "${NP:-}" ] && kill "$NP" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
echo '[{"id":"s1","sessionId":"s1-uuid","name":"busy","startedAt":1,"state":"working","status":"busy","kind":"background"}]' > "$T/agents.json"
mkdir "$T/bin"; printf '#!/bin/bash\necho x >> "%s/calls"; exec "%s/claude" "$@"\n' "$T" "$FAKE" > "$T/bin/claude"; chmod +x "$T/bin/claude"
export DECK_FIFO=$T/fifo DECK_REFRESH=2 DECK_DEBOUNCE=0.05 DECK_FAKE_AGENTS=$T/agents.json PATH="$T/bin:$FAKE:$PATH"
calls() { wc -l < "$T/calls" | tr -d ' '; }

DECK_AGENTS=claude bash "$HERE/env.sh" > "$OUT" 2>&1 < <(sleep 60) & WP=$!
for _ in $(seq 50); do [ -p "$T/fifo" ] && break; sleep 0.1; done
# nudge every 0.5 s for 7 s
( for _ in $(seq 14); do printf '\n' > "$T/fifo"; sleep 0.5; done ) & NP=$!
wait $NP; NP=""
hb=$(grep -c '"t":"hb"' "$OUT"); snaps=$(grep -c '"t":"snap"' "$OUT")
echo "in 7 s of constant nudges (refresh 2 s): $hb heartbeat(s), $snaps snapshot(s)"
[ "$hb" -ge 2 ] || { echo "heartbeat: FAIL (busy sandbox looks hung)"; exit 1; }
# a burst of nudges at once is one read (bash 4+; bash 3.2, macOS's /bin/bash, can't drain a burst: see env.sh)
if [ "$(bash -c 'echo ${BASH_VERSINFO[0]}')" -ge 4 ]; then
	before=$(calls); printf '\n\n\n\n\n' > "$T/fifo"; sleep 0.6
	echo "burst of 5 nudges: $(( $(calls) - before )) read(s)"
	[ $(( $(calls) - before )) = 1 ] || { echo "heartbeat: FAIL (a burst should be one read)"; exit 1; }
else
	echo "burst of 5 nudges: skipped (bash < 4 reads a burst line by line)"
fi
echo "heartbeat: pass"
