#!/bin/bash
# Environment watcher: one per environment, run through its host as
#   env DECK_AGENTS="claude codex" bash /path/to/env.sh
# from a directory that also holds every agent's fragment (and claude-notify.cjs): the plugin's own watcher/
# on this computer, ~/.local/share/opendeck-agent-sessions/watcher/ in a sandbox (copied in by the sbx host).
# Each agent's fragment (<agent>.sh next to this file, sourced at start) defines <agent>_probe, which sets PROBE to absent|down|up
# without forking, and optionally <agent>_start / _stop (on entering / leaving up), <agent>_reset (on a
# `probe` command), <agent>_tick <nudged> (line agents: read sessions, report them with `snap`), and for the
# overview keys' health <agent>_alive, which sets ALIVE to up (its harness answers), left (traces of one that went
# away without cleaning up, nothing answering) or none, without forking, and <agent>_login, which fails with 1 if
# it isn't logged in (a fork: asked only after a `health <agent>` command, for at most DECK_LOGIN_TIMEOUT s).
#
# Out, one JSON line each:
#   {"t":"agents","states":{"claude":"up","codex":"down"},"health":{"claude":"online","codex":"offline"}}
#                                                            at start, on a change, after a `probe` command
#   {"t":"snap","agent":"claude","sessions":[...]}           a line agent's sessions, when they change
#   {"t":"hb"}                                               when nothing else was printed for REFRESH s
# In, on stdin: `probe <agent>` (check again now), `health <agent>` (an overview key shows it: also check that it
# is logged in, which forks). EOF: the plugin is gone; exit.
set -u
REFRESH="${DECK_REFRESH:-180}"
POLL="${DECK_POLL:-2}"
DEBOUNCE="${DECK_DEBOUNCE:-0.1}"
DRAIN=0.01 # how long the rest of a burst may take to arrive
# macOS's /bin/bash is 3.2: read -t takes whole seconds only (and -t 0 never reads). There, poll in whole seconds
# and handle a burst's lines one round each (Claude's notifier already sends a burst as one line).
if [ "${BASH_VERSINFO[0]}" -lt 4 ]; then
	POLL=${POLL%%.*}; [ "${POLL:-0}" -ge 1 ] || POLL=1
	DRAIN=""
fi
AGENTS="${DECK_AGENTS:-}"
SAFETY="${DECK_SAFETY:-1800}" # rare forks (login checks) repeat this often
LOGIN_TIMEOUT="${DECK_LOGIN_TIMEOUT:-20}" # a login check that hangs this long counts as "can't tell"
DECK_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
for a in $AGENTS; do . "$DECK_DIR/$a.sh"; done

# Wake-ups: nudges from agents' notifiers and commands from stdin, both as lines on one FIFO (fd 3).
WATCH_DIR=$(mktemp -d)
FIFO="${DECK_FIFO:-$WATCH_DIR/fifo}"
[ -p "$FIFO" ] || { rm -f "$FIFO"; mkfifo -m 600 "$FIFO"; }
exec 3<>"$FIFO"
main=$$
exec 4<&0
{ while IFS= read -r l; do printf 'cmd %s\n' "$l" >&3; done; kill -TERM "$main" 2>/dev/null; } <&4 >/dev/null 2>&1 &
helper=$!
exec 4<&- 0</dev/null
trap 'exit 0' TERM INT HUP
trap 'for a in $AGENTS; do declare -F "${a}_stop" >/dev/null && "${a}_stop"; done; kill $helper 2>/dev/null; rm -rf "$WATCH_DIR"' EXIT

last_out=$SECONDS
out() { printf '%s\n' "$1"; last_out=$SECONDS; }

# A line agent's sessions, printed only when they changed.
snap() {
	local v="prev_$1"
	[ "${!v:-}" = "$2" ] && return
	printf -v "$v" '%s' "$2"
	out "{\"t\":\"snap\",\"agent\":\"$1\",\"sessions\":$2}"
}

report() {
	local a v s="" h=""
	for a in $AGENTS; do
		v="st_$a"; s="$s\"$a\":\"${!v}\","
		v="hl_$a"; [ -n "${!v:-}" ] && h="$h\"$a\":\"${!v}\","
	done
	out "{\"t\":\"agents\",\"states\":{${s%,}},\"health\":{${h%,}}}"
}

# Kills process $1 and everything under it (pgrep, where there is one).
kill_tree() {
	local c
	for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done
	kill "$1" 2>/dev/null
}

# Runs "$@" (e.g. an agent's _login) in the background for at most LOGIN_TIMEOUT s, so a hung CLI can't stall the
# loop: its exit status, or 124 once it was killed with what it started.
bounded() {
	local pid n=0
	"$@" &
	pid=$!
	while kill -0 "$pid" 2>/dev/null; do
		if [ $n -ge $((LOGIN_TIMEOUT * 10)) ]; then
			kill_tree "$pid"
			wait "$pid" 2>/dev/null
			return 124
		fi
		sleep 0.1
		n=$((n + 1))
	done
	wait "$pid"
}

# How agent $1's harness is doing, into HEALTH: online while it answers; crashed if it left traces after this watcher
# saw it online (traces from before, e.g. a sandbox stopped under it, are offline); offline otherwise. Not logged in
# = problem (unless crashed), checked once a `health` command asked for it, then on a change and every SAFETY s.
health_of() {
	local a=$1 v seen="seen_$1" want="login_want_$1" at="login_at_$1" ok="login_ok_$1" last="health_last_$1"
	HEALTH=offline
	v="st_$a"
	[ "${!v:-}" = absent ] && return 0
	"${a}_alive"
	case $ALIVE in
	up) HEALTH=online; printf -v "$seen" 1 ;;
	left) [ "${!seen:-0}" = 1 ] && HEALTH=crashed ;;
	esac
	if [ "${!want:-0}" = 1 ] && declare -F "${a}_login" >/dev/null &&
		{ [ "$HEALTH" != "${!last:-}" ] || [ -z "${!at:-}" ] || [ $((SECONDS - ${!at})) -ge "$SAFETY" ]; }; then
		printf -v "$at" '%s' "$SECONDS"
		bounded "${a}_login"
		if [ $? = 1 ]; then printf -v "$ok" 0; else printf -v "$ok" 1; fi # logged in, or can't tell (failed, hung)
	fi
	printf -v "$last" '%s' "$HEALTH"
	[ "${!ok:-1}" = 0 ] && [ $HEALTH != crashed ] && HEALTH=problem
	return 0
}

# Probes every agent; reports if a state changed (or $1 = force).
probe_all() {
	local a v changed=${1:-0}
	hash -r # `command -v` must see an agent removed or installed since the last probe
	for a in $AGENTS; do
		"${a}_probe"
		v="st_$a"
		[ "$PROBE" = "${!v:-}" ] && continue
		[ "${!v:-}" = up ] && declare -F "${a}_stop" >/dev/null && "${a}_stop"
		printf -v "$v" '%s' "$PROBE"
		if [ "$PROBE" = up ]; then
			unset "prev_$a" # the plugin dropped its sessions when it left up: report them again
			printf -v "nudge_$a" 1
			declare -F "${a}_start" >/dev/null && "${a}_start"
		fi
		changed=1
	done
	for a in $AGENTS; do
		declare -F "${a}_alive" >/dev/null || continue
		health_of "$a"
		v="hl_$a"
		[ "$HEALTH" = "${!v:-}" ] && continue
		printf -v "$v" '%s' "$HEALTH"
		changed=1
	done
	[ "$changed" = 1 ] && report
}

tick_all() {
	local a v n
	for a in $AGENTS; do
		v="st_$a" n="nudge_$a"
		[ "${!v}" = up ] && declare -F "${a}_tick" >/dev/null && "${a}_tick" "${!n:-0}"
		printf -v "$n" 0
	done
}

handle() {
	case "$1" in
	"cmd probe "*)
		local a=${1#cmd probe }
		declare -F "${a}_reset" >/dev/null && "${a}_reset"
		force=1 ;;
	"cmd health "*)
		local a=${1#cmd health }
		case " $AGENTS " in *" $a "*) printf -v "login_want_$a" 1 ;; esac
		force=1 ;;
	cmd*) ;;
	"nudge "*) printf -v "nudge_${1#nudge }" 1 ;;
	*) for a in $AGENTS; do printf -v "nudge_$a" 1; done ;; # a bare nudge: every line agent
	esac
}

for a in $AGENTS; do printf -v "nudge_$a" 1; done # first read
probe_all 1
tick_all
while :; do
	force=0
	if read -r -t "$POLL" -u 3 line; then
		handle "$line"
		sleep "$DEBOUNCE" # gather the rest of a burst (a Claude claim writes 3 files)
		while [ -n "$DRAIN" ] && read -r -t "$DRAIN" -u 3 line; do handle "$line"; done
	fi
	probe_all "$force"
	tick_all
	[ $((SECONDS - last_out)) -ge "$REFRESH" ] && out '{"t":"hb"}'
done
