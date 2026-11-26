#!/bin/bash
# Host-side checks for the Codex agent (docs/research/codex.md).
# Run on the laptop, not in a sandbox:
#   ./codex-host-checks.sh <running-sandbox-with-codex> [--stop-test] 2>&1 | tee codex-host-checks.log
# Read-only except:
#   - check 6 starts the Codex daemon in the sandbox if it isn't running (harmless; the TUI would do the same)
#   - check 9 runs one turn against a non-existent model (fails at once; no tools, read-only sandbox)
#   - check 10 (--stop-test only, asks first) STOPS the sandbox, which ends every session in it
#   - check 11 opens one Konsole window (manual)
# Needs: sbx, jq, timeout. Optional: node >= 22 on the host for checks 7 and 9 (uses ./rpc.mjs).
set -u
SB=${1:?running sandbox name}; STOPTEST=${2:-}
HERE=$(cd "$(dirname "$0")" && pwd)
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
hr(){ printf '\n=== %s\n' "$*"; }
T(){ timeout --foreground -k 2 "$@"; }
in_sb(){ T 30 sbx exec "$SB" sh -c "$1" </dev/null; }
# Same command the plugin would run as the watcher
PROXY='codex app-server daemon start >/dev/null 2>&1; exec codex app-server proxy'
UPGRADE='GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
HAVE_NODE=$(node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null && echo 1)
rpc(){ # rpc <steps-json>  → prints the incoming messages as JSON lines
	printf '%s' "$1" > "$TMP/steps.json"; : > "$TMP/rpc.log"
	RPC_CMD=$(jq -cn --arg sb "$SB" --arg p "$PROXY" '["sbx","exec","-i",$sb,"sh","-c",$p]') \
		T 120 node "$HERE/rpc.mjs" "$TMP/rpc.log" "$TMP/steps.json" >/dev/null 2>&1
	jq -c 'select(.dir=="in")' "$TMP/rpc.log"
}

hr "0. versions"
sbx version 2>/dev/null || sbx --version
in_sb 'codex --version; command -v codex; command -v node || echo "node: none (npm shim needs it)"'
[ -n "$HAVE_NODE" ] && echo "host node: ok" || echo "host node: missing or < 22 (checks 7 and 9 skipped)"

hr "1. sbx ls: agent field per sandbox (what do Codex sandboxes report?)"
T 5 sbx ls --format json | jq -c '.[] | {name, agent, status}'

hr "2. how sbx makes Codex sandboxes: built-in agent or kit?"
T 5 sbx create --help 2>&1 | sed -n '/Available Commands\|Agents\|agents/,/^$/p' | head -20
T 5 sbx create codex --help 2>&1 | head -12
T 5 sbx run --help 2>&1 | grep -iE 'kit|agent' | head -8

hr "3. Codex inside $SB: login, daemon, where ~/.codex lives"
in_sb 'codex login status 2>&1 | head -1; codex app-server daemon version 2>&1; echo; ls -ld ~/.codex; findmnt -T ~/.codex -o TARGET,SOURCE,FSTYPE 2>/dev/null || df -h ~/.codex'

hr "4. both agents present? (transparent backend detection)"
in_sb 'for a in claude codex; do printf "%s: " $a; command -v $a || echo absent; done'

hr "5. self-update: updater process and feature flag"
in_sb 'pgrep -fa "[p]id-update-loop|[a]pp-server --listen" | cut -c1-140; codex features list 2>/dev/null | grep -E "in_app_updates|daemon_auto_start"; ls ~/.codex/packages/app-server-daemon/ 2>/dev/null; cat ~/.codex/packages/app-server-daemon/auto-update-version 2>/dev/null; echo'

hr "6. watcher transport through sbx exec: WebSocket upgrade (expect HTTP/1.1 101), and latency"
time ( (printf "$UPGRADE"; sleep 2) | T 30 sbx exec -i "$SB" sh -c "$PROXY" | head -c 200 | head -1 | tr -d '\r' )

hr "7. JSON-RPC through sbx exec: initialize, loaded threads, recent TUI threads"
if [ -n "$HAVE_NODE" ]; then
	time rpc '[{"call":"thread/loaded/list","params":{}},{"call":"thread/list","params":{"limit":5}},{"exit":true}]' |
		jq -c 'if .id==1 then {initialize: .result.userAgent} elif .id==2 then {loaded: .result.data} elif .id==3 then {recent: [.result.data[] | {id: .id[0:8], name, originator, status: .status.type, updatedAt: (.updatedAt | todate)}]} else empty end'
else echo "skipped (no node >= 22 on host)"; fi

hr "8. orphan check: kill the host-side sbx client hard; does the in-sandbox proxy exit?"
before=$(in_sb 'pgrep -fc "[a]pp-server proxy" || true')
mkfifo "$TMP/in"; (exec 3<>"$TMP/in"; sbx exec -i "$SB" sh -c "$PROXY" <&3 >/dev/null 2>&1) & CL=$!
sleep 4; during=$(in_sb 'pgrep -fc "[a]pp-server proxy" || true')
{ pkill -KILL -P "$CL"; kill -KILL "$CL"; wait "$CL"; } 2>/dev/null; sleep 5
after=$(in_sb 'pgrep -fc "[a]pp-server proxy" || true')
echo "proxies in sandbox: before=$before during=$during after-kill=$after  (expect after == before)"

hr "9. failed state: a turn on a non-existent model (what status does turn/completed carry?)"
if [ -n "$HAVE_NODE" ]; then
	rpc '[{"call":"thread/start","params":{"model":"deck-no-such-model","approvalPolicy":"untrusted","sandbox":"read-only","ephemeral":true},"as":"t"},
	      {"call":"turn/start","params":{"threadId":"$t.thread.id","input":[{"type":"text","text":"Reply with OK."}]}},
	      {"waitFor":"turn/completed","timeout":60000},{"wait":1500},{"exit":true}]' |
		jq -c 'select(.method and (.method | test("thread/status/changed|turn/completed|^error$"))) | {method, status: (.params.status // .params.turn.status // null), error: ((.params.turn.error // .params.error // null) | tostring | .[0:160])}'
else echo "skipped (no node >= 22 on host)"; fi

hr "10. ~/.codex across a sandbox stop (auth, sessions, daemon afterwards)"
if [ "$STOPTEST" = --stop-test ]; then
	loaded=$(in_sb 'ls ~/.codex/sessions >/dev/null 2>&1; echo') # wake check
	read -r -p "This STOPS $SB and ends every Claude/Codex session in it. Continue? [y/N] " a
	if [ "$a" = y ]; then
		in_sb 'date +%s > ~/.codex/deck-marker; find ~/.codex/sessions -name "*.jsonl" 2>/dev/null | wc -l'
		T 60 sbx stop "$SB"; sleep 5; T 5 sbx ls --format json | jq -c ".[] | select(.name==\"$SB\") | {status}"
		T 120 sbx exec "$SB" sh -c 'echo "marker: $(cat ~/.codex/deck-marker 2>/dev/null || echo LOST)"; find ~/.codex/sessions -name "*.jsonl" 2>/dev/null | wc -l; codex login status 2>&1 | head -1; codex app-server daemon version 2>&1 | head -c 200; echo; rm -f ~/.codex/deck-marker' </dev/null
		echo "expect: marker kept, same session count, still logged in, daemon status stopped (the watcher starts it)"
	fi
else echo "skipped (pass --stop-test to run; stops the sandbox)"; fi

hr "11. MANUAL: attach from Konsole, then detach by closing the window"
cat <<EOF
  1. In $SB start a session and leave it working:  sbx exec -it $SB codex   (give it a longish text-only prompt)
     then close that terminal while it works.
  2. Attach the way the deck will:
       konsole --separate -p tabtitle="$SB • codex • test" -e sbx exec -it $SB codex resume --last --remote unix://
     Expect: history shown, turn still running.
  3. Close the Konsole window. Re-run check 7: the thread should still be in "loaded" and finish on its own.
  4. Optional: attach again and press Ctrl+C mid-turn; note the dialog's default option.
EOF
