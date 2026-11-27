#!/bin/bash
# codex-proxy.sh against the fake codex and daemon (dev/fake). Needs node.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
FAKE=$(cd "$HERE/../dev/fake" && pwd)
command -v node >/dev/null || { echo "codex-proxy: SKIP (no node)"; exit 0; }
T=$(mktemp -d); OUT=$T/out; LOG=$T/codex.log
export CODEX_HOME=$T/codex DECK_FAKE_LOG=$LOG PATH="$FAKE:$PATH" DECK_POLL=0.1
SOCK=$CODEX_HOME/app-server-control/app-server-control.sock
SP="" DP=""
cleanup() { exec 5>&- 2>/dev/null; [ -n "$SP" ] && kill "$SP" 2>/dev/null; [ -n "$DP" ] && kill -9 "$DP" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }
calls() { grep -c "^codex app-server $1" "$LOG" 2>/dev/null || true; }
waits() { grep -c "^deck-wait $1" "$OUT" || true; }
until_() { for _ in $(seq 50); do eval "$1" && return 0; sleep 0.1; done; return 1; }
daemon_up() { : > "$T/daemon.out"; codex-daemon > "$T/daemon.out" & DP=$!; until_ '[ -s "$T/daemon.out" ]'; }
daemon_kill() { kill -9 "$DP"; wait "$DP" 2>/dev/null; DP=""; }
# fd 5 = the plugin's end of the script's stdin; closing it = plugin gone.
start() {
	[ -n "$SP" ] && kill "$SP" 2>/dev/null
	rm -f "$T/in"; mkfifo "$T/in"; : > "$OUT"; : > "$LOG"
	env DECK_REFRESH="${1:-600}" bash -c "$(cat "$HERE/codex-proxy.sh")" < "$T/in" > "$OUT" 2>&1 & SP=$!
	exec 5> "$T/in"
}
alive() { kill -0 "$SP" 2>/dev/null; }
upgrade() { printf 'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n' >&5; }

# 1. No daemon
start 1
sleep 2.5
check "no daemon: says 'none' once a heartbeat (refresh 1 s, 2.5 s)" "$([ "$(waits none)" -ge 2 ] && echo yes)" yes
check "no daemon: no codex process started" "$(wc -l < "$LOG" | tr -d ' ')" 0
check "no daemon: still waiting" "$(alive && echo alive)" alive

# 2. Plugin gone while waiting
exec 5>&-
until_ '! alive'; check "stdin EOF while waiting: exits" "$(alive && echo alive || echo gone)" gone

# 3. Daemon starts
start
sleep 0.3
daemon_up
until_ 'grep -q "^deck-ready" "$OUT"'; check "daemon up: deck-ready" "$(grep -c '^deck-ready' "$OUT")" 1
upgrade
until_ 'grep -q "101 Switching" "$OUT"'; check "upgrade sent after ready: 101 from the proxy" "$(grep -c '101 Switching' "$OUT")" 1
check "one probe, one proxy, no daemon start" "$(calls 'daemon version') $(calls proxy) $(calls 'daemon start')" "1 1 0"

# 4. Daemon killed: proxy exits on the next write; a new feed waits on the leftover socket
daemon_kill
sleep 0.5
check "daemon killed: proxy still up until the client writes" "$(alive && echo alive || echo gone)" alive
printf '\x89\x80\x00\x00\x00\x00' >&5
until_ '! alive'; check "daemon killed: proxy exits on the next write" "$(alive && echo alive || echo gone)" gone
check "leftover socket is still there" "$([ -S "$SOCK" ] && echo yes)" yes
start 600
sleep 2
check "leftover socket: says 'down'" "$(waits down)" 1
check "leftover socket: probed once, no proxy (refresh 600 s)" "$(calls 'daemon version') $(calls proxy)" "1 0"

# 5. New daemon on the leftover path
daemon_up
until_ 'grep -q "^deck-ready" "$OUT"'; check "new daemon on the leftover path: deck-ready" "$(grep -c '^deck-ready' "$OUT")" 1
exec 5>&-; until_ '! alive'

# 6. Dead socket is re-probed every refresh
daemon_kill
start 1
sleep 2.6
n=$(calls 'daemon version')
check "leftover socket, refresh 1 s: re-probed (2–4 in 2.6 s)" "$([ "$n" -ge 2 ] && [ "$n" -le 4 ] && echo yes || echo "no ($n)")" yes
exec 5>&-; until_ '! alive'

# 7. Clean stop
daemon_up
kill -TERM "$DP"; wait "$DP" 2>/dev/null; DP=""
start
sleep 0.5
check "clean stop: socket removed, says 'none'" "$([ -S "$SOCK" ] && echo socket || echo nosocket) $(waits none)" "nosocket 1"
exec 5>&-; until_ '! alive'

[ $fail = 0 ] && echo "codex-proxy: pass" || { echo "codex-proxy: FAIL"; exit 1; }
