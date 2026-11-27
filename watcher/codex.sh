#!/bin/bash
# Codex watcher: run in the environment through its host as  bash -c "$(cat codex.sh)"
# Waits for the Codex daemon (never starts it: `codex` does), then execs `codex app-server proxy`. Until
# then it prints `deck-wait none|down` (also every REFRESH s, as the heartbeat), then `deck-ready`; the
# plugin sends its upgrade only after that. Exits on stdin EOF.
set -u
REFRESH="${DECK_REFRESH:-180}"
POLL="${DECK_POLL:-2}"
SOCK="${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"

command -v codex >/dev/null || { echo "deck-error codex not found"; exit 127; }

ident() { stat -L -c '%d:%i:%Y' "$SOCK" 2>/dev/null || stat -L -f '%d:%i:%m' "$SOCK" 2>/dev/null; }

shown="" said=0 stale="" probed=0
while :; do
	if [ -S "$SOCK" ]; then
		id=$(ident)
		# A killed daemon leaves its socket, and a restart may reuse its identity: probe, and re-probe a dead one.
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
	read -r -t "$POLL" _ || [ $? -gt 128 ] || exit 0 # timeout, or EOF: plugin gone
done
