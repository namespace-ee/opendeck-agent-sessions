#!/bin/bash
# Codex daemon lifecycle, for the feed's wait (research/codex.md, "Daemon lifecycle", L1–L9). Runs in a
# throwaway CODEX_HOME with a copy of the login, so the real daemon in ~/.codex is left alone. Needs a logged-in
# codex (0.172.0 when recorded) and python3 (pty.py drives the TUI). Usage: daemon-lifecycle.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
CH=$(mktemp -d "$HOME/.codex-lifecycle.XXXXXX"); export CODEX_HOME=$CH # not under /tmp: codex warns there
cp ~/.codex/auth.json "$CH/"; [ -f ~/.codex/config.toml ] && cp ~/.codex/config.toml "$CH/"
SOCK=$CH/app-server-control/app-server-control.sock
daemonpid() { pgrep -f "$CH/packages/app-server-daemon/releases/.*app-server --listen" | tr '\n' ' '; }
cleanup() { pkill -9 -f "$CH/packages/" 2>/dev/null; rm -rf "$CH"; }
trap cleanup EXIT
TIMEFORMAT='  %R s real, %U+%S s cpu'
sock() { printf '  link: %s; -S: %s; identity %s\n' "$(readlink "$SOCK" || echo none)" "$([ -S "$SOCK" ] && echo yes || echo no)" "$(stat -L -c '%d:%i:%Y' "$SOCK" 2>/dev/null || echo -)"; }
rc() { "$@" </dev/null >/dev/null 2>&1; echo "  $* -> exit $?"; }

echo "== no daemon"; sock; rc codex app-server daemon version; rc codex app-server proxy
echo "== L7: daemon start in a fresh home"; time codex app-server daemon start 2>&1 | grep -m1 'Installing daemon'; sock
echo "== L6: probe cost, up"; for _ in 1 2 3; do time codex app-server daemon version >/dev/null; done
echo "== L3: clean stop"; codex app-server daemon stop >/dev/null 2>&1; sock; rc codex app-server proxy
echo "== L5: restart, socket every 50 ms"; codex app-server daemon start >/dev/null 2>&1
codex app-server daemon restart >/dev/null 2>&1 & r=$!; last=""
for i in $(seq 80); do cur="pid=$(daemonpid) $(sock)"; [ "$cur" != "$last" ] && echo "  t=$((i * 50))ms $cur" && last=$cur; sleep 0.05; done; wait $r
echo "== L4: kill -9"; kill -9 $(daemonpid); sleep 1; sock; rc codex app-server proxy; rc codex app-server daemon version
echo "== L6: probe cost, down"; time codex app-server daemon version >/dev/null 2>&1
mkdir -p "$CH/work"; cd "$CH/work"
for from in dead none; do
	[ $from = none ] && codex app-server daemon stop >/dev/null 2>&1
	echo "== L1: a TUI from a $from socket: daemon before '$(daemonpid)'"
	python3 -I "$HERE/pty.py" "$CH/tui-$from.log" 8 hup 2 -- codex >/dev/null 2>&1
	echo "  daemon after '$(daemonpid)'"; sock
done
codex features list 2>/dev/null | grep daemon_auto_start

echo "== L9: does a connected proxy notice its daemon going away?"
UP=$'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
for how in kill9 stop restart; do
	codex app-server daemon start >/dev/null 2>&1
	rm -f "$CH/p.in"; mkfifo "$CH/p.in"
	codex app-server proxy < "$CH/p.in" > "$CH/p.out" 2>/dev/null & P=$!
	exec 7> "$CH/p.in"; printf '%s' "$UP" >&7; sleep 1
	case $how in kill9) kill -9 $(daemonpid) ;; stop) codex app-server daemon stop >/dev/null 2>&1 ;; restart) codex app-server daemon restart >/dev/null 2>&1 ;; esac
	sleep 10; kill -0 $P 2>/dev/null && r="still running after 10 s" || r="exited"
	printf '\x89\x80\x00\x00\x00\x00' >&7; sleep 1 # one client ping
	kill -0 $P 2>/dev/null && r="$r; still running after a ping" || { wait $P; r="$r; exited $? after a ping"; }
	echo "  $how: $r"
	exec 7>&-; kill $P 2>/dev/null; wait $P 2>/dev/null
done
