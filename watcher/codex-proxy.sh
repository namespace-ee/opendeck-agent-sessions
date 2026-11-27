#!/bin/bash
# codex-proxy: the Codex feed, started by the plugin as
#   sbx exec -i <sandbox> env DECK_REFRESH=<s> bash -c "$(cat codex-proxy.sh)"
# Waits until the Codex app-server daemon is up, then becomes `codex app-server proxy`, which relays the
# daemon's control socket over stdio (WebSocket, JSON-RPC).
#
# It never starts the daemon. Every interactive Codex session runs in it, and `codex` starts it when it
# isn't running (daemon_auto_start), so without a daemon there is no session to show. Starting one would
# cost 180–290 MB (daemon and its updater) for nothing, and in a fresh home it installs the daemon package first.
#
# Until the proxy takes over stdout, it prints one line per event:
#   deck-wait none   no socket: no daemon has run, or it stopped cleanly
#   deck-wait down   a socket nobody answers on (the daemon was killed, e.g. with its sandbox)
#                    Printed at start, on a change, and every REFRESH s (the plugin's heartbeat).
#   deck-ready       the daemon answered. The plugin sends its WebSocket upgrade only after this line,
#                    so nothing it writes is read here.
#   deck-error <msg>
# While it waits, stdin is read only to notice EOF: the plugin went away, so exit at once (an orphan
# would keep the sandbox awake).
#
# Cost while waiting: none of the checks fork (`[ -S ]` is a builtin and `read -t` is the sleep), except
# a daemon probe (~0.25 s CPU) when the socket appears or changes, and once per REFRESH s while it is down.
set -u
REFRESH="${DECK_REFRESH:-180}"
POLL="${DECK_POLL:-2}"
SOCK="${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"

command -v codex >/dev/null || { echo "deck-error codex not found"; exit 127; }

# Identity of the socket file (a symlink into /tmp in Codex 0.172): a new daemon makes a new one.
ident() { stat -L -c '%d:%i:%Y' "$SOCK" 2>/dev/null || stat -L -f '%d:%i:%m' "$SOCK" 2>/dev/null; }

shown="" said=0 stale="" probed=0
while :; do
	if [ -S "$SOCK" ]; then
		id=$(ident)
		# A socket can outlive its daemon, and a restart can recreate it with the same identity: probe a new
		# one at once, and a down one again every REFRESH s.
		if [ "$id" != "$stale" ] || [ $((SECONDS - probed)) -ge "$REFRESH" ]; then
			probed=$SECONDS
			if codex app-server daemon version </dev/null >/dev/null 2>&1; then
				echo deck-ready
				exec codex app-server proxy
			fi
			stale=$id
		fi
		now=down
	else
		now=none stale=""
	fi
	if [ "$now" != "$shown" ] || [ $((SECONDS - said)) -ge "$REFRESH" ]; then
		echo "deck-wait $now"
		shown=$now said=$SECONDS
	fi
	read -r -t "$POLL" _ || [ $? -gt 128 ] || exit 0 # >128: timed out; else EOF
done
