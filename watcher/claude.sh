#!/bin/bash
# Claude's part of the environment watcher (env.sh). A line agent: its sessions are
# `claude agents --json --all`, background ones only, read when a file it is built from changes (a Node
# notifier, inotify through fs.watch). Without Node, or if the notifier dies, read every REFRESH s.
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CLAUDE_SAFETY="${DECK_SAFETY:-1800}" # with a notifier: read this often anyway, in case it missed something
claude_bin="" claude_notifier="" claude_read_at=0

# The notifier (claude-notify.cjs, next to this file) writes `nudge claude` to fd 3 (the environment
# watcher's FIFO) when one of these changes.
# Files `claude agents` is built from (Claude Code 2.1.33x):
#   daemon/roster.json       background workers known to the daemon (a kill or a claim rewrites it)
#   jobs/<id>/               one per background session; deleted when the session is removed (ctrl+x)
#   jobs/<id>/state.json     working / blocked / done ...
#   sessions/<pid>.json      one per running session: name, busy / idle, kind
# They are replaced by atomic rename. A change nudges only if the file differs once the fields that
# churn while a session works are left out; anything unparseable counts as a change.
claude_probe() {
	if command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ]; then PROBE=up; else PROBE=absent; fi
}

claude_start() {
	claude_bin=$(command -v claude || echo "$HOME/.local/bin/claude")
	if [ -z "${DECK_NO_NOTIFY:-}" ] && command -v node >/dev/null; then
		if [ -n "${DECK_NOTIFY_DEBUG:-}" ]; then node "$DECK_DIR/claude-notify.cjs" "$CLAUDE_DIR" 50 </dev/null >/dev/null &
		else node "$DECK_DIR/claude-notify.cjs" "$CLAUDE_DIR" 50 </dev/null >/dev/null 2>&1 &
		fi
		claude_notifier=$!
	fi
}

claude_stop() { [ -n "$claude_notifier" ] && kill "$claude_notifier" 2>/dev/null; claude_notifier=""; }

claude_tick() {
	local age=$((SECONDS - claude_read_at)) notifying=0 cur
	[ -n "$claude_notifier" ] && kill -0 "$claude_notifier" 2>/dev/null && notifying=1
	if [ "$1" = 1 ] || { [ $notifying = 0 ] && [ $age -ge "$REFRESH" ]; } || [ $age -ge "$CLAUDE_SAFETY" ]; then
		claude_read_at=$SECONDS
		cur=$("$claude_bin" agents --json --all </dev/null 2>/dev/null |
			jq -c 'map(select(.kind=="background") | {id, sessionId, name, startedAt, state, status}) | sort_by(.startedAt)') || return
		[ -n "$cur" ] && snap claude "$cur"
	fi
}
