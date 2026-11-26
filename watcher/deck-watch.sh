#!/bin/bash
# deck-watch: runs inside a sandbox, started by the plugin as
#   sbx exec -i <sandbox> bash -c "$(cat deck-watch.sh)"
# Prints one JSON line per change of the background-session list, and a heartbeat per refresh:
#   {"t":"snap","at":<ms>,"sessions":[{id,sessionId,name,startedAt,state,status}, ...]}
#   {"t":"hb","at":<ms>}
# Hooks wake it early by writing a newline to $FIFO (see install-hooks.sh).
set -u
# Fixed path: hooks run in sessions started by the Claude daemon, whose environment (XDG_RUNTIME_DIR
# etc.) can differ from this exec's. Must match the hook command in install-hooks.sh.
FIFO="${DECK_FIFO:-/tmp/deck-watch-$(id -u).fifo}"
REFRESH="${DECK_REFRESH:-180}"    # seconds between unprompted refreshes (each read costs ~0.24 s CPU)
DEBOUNCE="${DECK_DEBOUNCE:-0.4}"  # hooks fire a few ms before `claude agents` shows the new state
FOLLOWUP="${DECK_FOLLOWUP:-2}"    # second read after a nudge, for late state writes

CLAUDE=$(command -v claude || echo "$HOME/.local/bin/claude")
[ -x "$CLAUDE" ] || { printf '{"t":"error","msg":"claude not found"}\n'; exit 127; }
[ -p "$FIFO" ] || { rm -f "$FIFO"; mkfifo -m 600 "$FIFO"; }
exec 3<>"$FIFO" # held open read-write: hook writers never block while we live

# Exit when the plugin goes away: our stdin is the plugin's pipe through `sbx exec -i`, so it reaches
# EOF when the plugin exits or is killed. Without this an orphaned watcher would keep the sandbox
# awake forever.
main=$$
exec 4<&0 # a background job's stdin is /dev/null in a non-interactive shell; keep the real one on fd 4
{ cat <&4 >/dev/null; kill -TERM "$main" 2>/dev/null; } &
helper=$!
exec 4<&- # only the helper needs it
trap 'exit 0' TERM INT HUP
trap 'kill "$helper" 2>/dev/null' EXIT # never leave the helper behind

prev=""
last_out=$SECONDS # when we last printed anything; the plugin needs a line at least every REFRESH
emit() {
	local cur
	cur=$("$CLAUDE" agents --json --all </dev/null 2>/dev/null |
		jq -c 'map(select(.kind=="background") | {id, sessionId, name, startedAt, state, status}) | sort_by(.startedAt)') || return
	[ -n "$cur" ] || return
	if [ "$cur" != "$prev" ]; then
		printf '{"t":"snap","at":%s,"sessions":%s}\n' "$(date +%s%3N)" "$cur"
		prev=$cur
		last_out=$SECONDS
	fi
}
heartbeat() { printf '{"t":"hb","at":%s}\n' "$(date +%s%3N)"; last_out=$SECONDS; }
drain() { while read -r -t 0.05 -u 3 _; do :; done; }

emit
while :; do
	# Wait for a nudge, but never past the next heartbeat: a busy sandbox nudges constantly, and if its
	# states don't change we'd otherwise print nothing and look hung to the plugin.
	wait=$((REFRESH - (SECONDS - last_out))); [ "$wait" -lt 1 ] && wait=1
	if read -r -t "$wait" -u 3 _; then
		sleep "$DEBOUNCE"; drain; emit
		if read -r -t "$FOLLOWUP" -u 3 _; then sleep "$DEBOUNCE"; drain; fi
		emit
	else
		emit # unprompted refresh catches anything hooks missed
	fi
	[ $((SECONDS - last_out)) -ge "$REFRESH" ] && heartbeat
done
