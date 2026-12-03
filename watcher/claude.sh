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

# Health of Claude's supervisor (`claude daemon`), for the overview keys. It runs on demand (started by `claude agents`
# or a background session) and exits by itself when idle; a clean exit (idle, `claude daemon stop`) removes
# daemon.status.json, a crash leaves it naming a dead pid. So: that pid alive with the start time it recorded =
# online; the file left behind = crashed, if this watcher saw it online (else it is left over from before, e.g. a
# sandbox stopped under it: offline); no file = offline. Read without forking. Not logged in = problem: asked
# (`claude auth status`, a fork) only once an overview key shows Claude here (`health claude`), then when the health
# changes and every CLAUDE_SAFETY s.
claude_seen=0 claude_auth=1 claude_auth_at=-1 claude_last="" claude_auth_wanted=0
claude_health() {
	local f="$CLAUDE_DIR/daemon.status.json" txt="" pid="" start=""
	HEALTH=offline
	[ "${st_claude:-}" = absent ] && return
	if [ -f "$f" ]; then
		IFS= read -r -d '' txt < "$f" || true
		[[ $txt =~ \"supervisorPid\"[[:space:]]*:[[:space:]]*([0-9]+) ]] && pid=${BASH_REMATCH[1]}
		[[ $txt =~ \"supervisorProcStart\"[[:space:]]*:[[:space:]]*\"?([0-9]+) ]] && start=${BASH_REMATCH[1]}
		if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && claude_started "$pid" "$start"; then HEALTH=online
		elif [ $claude_seen = 1 ]; then HEALTH=crashed
		fi
	fi
	[ $HEALTH = online ] && claude_seen=1
	if [ $claude_auth_wanted = 1 ] && { [ "$HEALTH" != "$claude_last" ] || [ $claude_auth_at -lt 0 ] || [ $((SECONDS - claude_auth_at)) -ge "$CLAUDE_SAFETY" ]; }; then
		claude_auth_at=$SECONDS
		case "$("${claude_bin:-claude}" auth status </dev/null 2>/dev/null)" in
		*'"loggedIn": false'* | *'"loggedIn":false'*) claude_auth=0 ;;
		*) claude_auth=1 ;; # logged in, or can't tell
		esac
	fi
	claude_last=$HEALTH
	[ $claude_auth = 0 ] && [ $HEALTH != crashed ] && HEALTH=problem
	return 0
}

# Is pid $1 the process that started at $2 (clock ticks since boot, field 22 of /proc/<pid>/stat)? Without /proc
# (macOS) or a recorded start, alive is enough.
claude_started() {
	local stat rest
	[ -n "$2" ] && [ -r "/proc/$1/stat" ] || return 0
	IFS= read -r stat < "/proc/$1/stat" || return 0
	rest=${stat##*) } # after the command name, which may hold spaces and parentheses: fields 3…
	set -- "$2" $rest
	[ "${21}" = "$1" ] # field 22 is the 20th after ")"; $1 is the recorded start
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
