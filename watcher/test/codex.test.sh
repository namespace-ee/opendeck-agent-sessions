#!/bin/bash
# Codex's probe in the environment watcher (codex.sh + env.sh), against the fake codex and daemon (dev/fake).
# Needs node.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
FAKE=$(cd "$HERE/../dev/fake" && pwd)
command -v node >/dev/null || { echo "codex: SKIP (no node)"; exit 0; }
T=$(mktemp -d); OUT=$T/out; LOG=$T/codex.log
# Only the fakes, and nothing else called codex, on PATH: removing the link uninstalls it.
mkdir "$T/bin"; ln -s "$FAKE/codex" "$T/bin/codex"; ln -s "$FAKE/codex-daemon" "$T/bin/codex-daemon"
ln -s "$(command -v node)" "$T/bin/node" # the fakes are node scripts; node may live outside /usr/bin (Homebrew)
export CODEX_HOME=$T/codex DECK_FAKE_LOG=$LOG PATH="$T/bin:/usr/bin:/bin" DECK_POLL=0.1 DECK_AGENTS=codex
SOCK=$CODEX_HOME/app-server-control/app-server-control.sock
WP="" DP=""
cleanup() { exec 5>&- 2>/dev/null; [ -n "$WP" ] && kill "$WP" 2>/dev/null; [ -n "$DP" ] && kill -9 "$DP" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }
probes() { grep -c "^codex app-server daemon version" "$LOG" 2>/dev/null || true; }
state() { grep '"t":"agents"' "$OUT" | tail -1 | sed 's/.*"states":{[^}]*"codex":"\([a-z]*\)".*/\1/'; }
health() { grep '"t":"agents"' "$OUT" | tail -1 | sed 's/.*"health":{[^}]*"codex":"\([a-z]*\)".*/\1/'; }
logins() { grep -c "^codex login status" "$LOG" 2>/dev/null || true; }
reports() { grep -c '"t":"agents"' "$OUT" || true; }
until_() { for _ in $(seq 50); do eval "$1" && return 0; sleep 0.1; done; return 1; }
daemon_up() { : > "$T/daemon.out"; codex-daemon > "$T/daemon.out" & DP=$!; until_ '[ -s "$T/daemon.out" ]'; }
daemon_kill() { kill -9 "$DP"; wait "$DP" 2>/dev/null; DP=""; }
# fd 5 = the plugin's end of the watcher's stdin; closing it = plugin gone.
start() {
	[ -n "$WP" ] && kill "$WP" 2>/dev/null
	rm -f "$T/in"; mkfifo "$T/in"; : > "$OUT"; : > "$LOG"
	env DECK_REFRESH="${1:-600}" bash "$HERE/env.sh" < "$T/in" > "$OUT" 2>&1 & WP=$!
	exec 5> "$T/in"
}
alive() { kill -0 "$WP" 2>/dev/null; }
stop() { exec 5>&-; until_ '! alive'; }

# 1. No daemon
start 1
sleep 2.5
check "no daemon: down, offline" "$(state) $(health)" "down offline"
check "no daemon: no codex process at all (no overview key: no login check)" "$(wc -l < "$LOG" | tr -d ' ')" 0
check "heartbeats (refresh 1 s, 2.5 s)" "$([ "$(grep -c '"t":"hb"' "$OUT")" -ge 2 ] && echo yes)" yes

# 2. Plugin gone
exec 5>&-
until_ '! alive'; check "stdin EOF: exits" "$(alive && echo alive || echo gone)" gone

# 3. Daemon starts (as `codex` does)
start
daemon_up
until_ '[ "$(state)" = up ]'; check "daemon up: up, online" "$(state) $(health)" "up online"
check "one probe" "$(probes)" 1
echo "health codex" >&5 # an overview key shows Codex here
until_ '[ "$(logins)" = 1 ]'; check "health command: login checked once" "$(logins)" 1

# 4. Up stays up until the plugin asks (its channel notices a dead daemon)
daemon_kill
sleep 1
check "daemon killed: still up, no probe, no report (2 + the health command's)" "$(state) $(probes) $(reports)" "up 1 3"

# 5. The plugin's channel ended: it asks to probe
echo "probe codex" >&5
until_ '[ "$(reports)" -ge 4 ]'
check "probe command: probed, down (the socket is left over), crashed (seen online)" "$(state) $(probes) $(health)" "down 2 crashed"
check "health changed: login checked again" "$(logins)" 2
check "leftover socket still there" "$([ -S "$SOCK" ] && echo yes)" yes
sleep 1.5
check "dead socket: not probed again before the refresh (600 s)" "$(probes)" 2
echo "probe codex" >&5
until_ '[ "$(reports)" -ge 5 ]'
check "probe command on a dead socket: probed again, reported again" "$(state) $(probes) $(reports)" "down 3 5"
check "never a daemon start" "$(grep -c 'daemon start' "$LOG")" 0

# 6. A new daemon on the leftover path: noticed within a poll
daemon_up
until_ '[ "$(state)" = up ]'; check "new daemon: up without a command" "$(state) $(probes)" "up 4"
echo "probe codex" >&5 # the channel ended, but the daemon still answers
until_ '[ "$(reports)" -ge 7 ]'
check "probe command while up: probed, reported up again" "$(state) $(probes) $(reports)" "up 5 7"
stop

# 7. A dead socket is re-probed every refresh
daemon_kill
start 1
sleep 2.6
n=$(probes)
check "dead socket, refresh 1 s: re-probed (2–4 in 2.6 s)" "$([ "$n" -ge 2 ] && [ "$n" -le 4 ] && echo yes || echo "no ($n)")" yes
stop

# 8. Clean stop
daemon_up
kill -TERM "$DP"; wait "$DP" 2>/dev/null; DP=""
start
sleep 0.5
check "clean stop: no socket, down, offline, no probe" "$([ -S "$SOCK" ] && echo socket || echo nosocket) $(state) $(health) $(probes)" "nosocket down offline 0"
stop

# 8b. A socket left over from before this watcher (e.g. the sandbox stopped under the daemon): offline, not crashed
daemon_up
daemon_kill
start
until_ '[ "$(probes)" -ge 1 ]'; sleep 0.3
check "leftover dead socket, never seen alive: offline" "$(state) $(health)" "down offline"
stop

# 9. Uninstalled while up (the probe ran codex, so bash hashed its path: that must not keep it), then not installed
daemon_up
start
until_ '[ "$(state)" = up ]'
rm "$T/bin/codex"
until_ '[ "$(state)" = absent ]'
check "codex removed while up: absent" "$(state)" absent
stop
daemon_kill
PATH=/usr/bin:/bin start
sleep 0.5
check "codex not on PATH: absent" "$(state)" absent
stop

# 10. Login checks: not logged in = problem; a hung check is given up on (can't tell) and stalls nothing
ln -s "$FAKE/codex" "$T/bin/codex" # installed again (9 removed it)
daemon_up
DECK_FAKE_CODEX_LOGIN=out start
until_ '[ "$(state)" = up ]'
echo "health codex" >&5
until_ '[ "$(health)" = problem ]'; check "not logged in: problem" "$(state) $(health)" "up problem"
stop
DECK_FAKE_CODEX_LOGIN=hang DECK_LOGIN_TIMEOUT=1 start 1
until_ '[ "$(state)" = up ]'
echo "health codex" >&5
until_ '[ "$(logins)" = 1 ]'
sleep 2.5
check "hung login check: given up on, still online and reporting" "$(health) $(tail -1 "$OUT" | grep -c '"t":"hb"')" "online 1"
check "the hung codex was killed" "$(pgrep -f "$T/bin/codex login status" >/dev/null && echo running || echo gone)" gone
stop
daemon_kill

[ $fail = 0 ] && echo "codex: pass" || { echo "codex: FAIL"; exit 1; }
