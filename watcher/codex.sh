#!/bin/bash
# Codex's part of the environment watcher (env.sh). A stream agent: up while its daemon answers; the plugin
# then opens a channel (`codex app-server proxy`). The deck never starts the daemon: `codex` does.
# A killed daemon leaves its socket behind, so a socket is probed (`daemon version`, ~0.25 s CPU) when it
# appears or is newer than the last failed probe, and a dead one again every REFRESH s. Once up, it stays
# up until the plugin's channel ends and the plugin asks to probe again.
CODEX_SOCK="${CODEX_HOME:-$HOME/.codex}/app-server-control/app-server-control.sock"
codex_up=0 codex_dead=0 codex_probed=0

# Is $1 newer than $2? bash 3.2 (macOS's /bin/bash) compares whole seconds only: a daemon started in the second of a
# failed probe would look old until the next refresh. There, ask find (a fork, only while a dead socket is left over).
codex_newer() {
	if [ "${BASH_VERSINFO[0]}" -ge 4 ]; then [ "$1" -nt "$2" ]; else [ -n "$(find "$1" -newer "$2" 2>/dev/null)" ]; fi
}

codex_probe() {
	if ! command -v codex >/dev/null 2>&1; then PROBE=absent; return; fi
	if [ $codex_up = 1 ]; then PROBE=up; return; fi
	PROBE=down
	if [ ! -S "$CODEX_SOCK" ]; then codex_dead=0; return; fi
	if [ $codex_dead = 1 ] && ! codex_newer "$CODEX_SOCK" "$WATCH_DIR/codex-dead" && [ $((SECONDS - codex_probed)) -lt "$REFRESH" ]; then return; fi
	codex_probed=$SECONDS
	if codex app-server daemon version </dev/null >/dev/null 2>&1; then
		codex_up=1 codex_dead=0 PROBE=up
	else
		: > "$WATCH_DIR/codex-dead" # its mtime: a socket newer than this is a new daemon
		codex_dead=1
	fi
}

codex_reset() { codex_up=0 codex_dead=0; }

# The daemon, for the overview keys' health: up while it answers; a clean stop removes its socket, a crash leaves it
# answering nothing (codex_dead): left.
codex_alive() {
	ALIVE=none
	if [ "${st_codex:-}" = up ]; then ALIVE=up; elif [ $codex_dead = 1 ]; then ALIVE=left; fi
}

codex_login() {
	case "$(codex login status </dev/null 2>&1)" in
	*"Not logged in"*) return 1 ;;
	esac
}
