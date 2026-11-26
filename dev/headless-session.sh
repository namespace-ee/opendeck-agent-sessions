#!/bin/bash
# Dev/test only: a headless Wayland session (sway) with its own D-Bus, running OpenDeck.
# Usage: dev/headless-session.sh start|stop|env|shot <file.png>
# `eval "$(dev/headless-session.sh env)"` puts WAYLAND_DISPLAY / DBUS_SESSION_BUS_ADDRESS in your shell,
# so `opendeck --process-message ...` reaches this OpenDeck.
set -u
D=${DECK_DEV_DIR:-/tmp/deck-dev-$(id -u)}
mkdir -p "$D"
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}

envfile() { cat "$D/env" 2>/dev/null; }

case "${1:-}" in
start)
	[ -f "$D/sway.pid" ] && kill -0 "$(cat "$D/sway.pid")" 2>/dev/null && { echo "already running"; exit 0; }
	eval "$(dbus-launch --sh-syntax 2>/dev/null || dbus-daemon --session --fork --print-address=1 | sed 's/^/DBUS_SESSION_BUS_ADDRESS=/')"
	export DBUS_SESSION_BUS_ADDRESS
	printf 'xwayland disable\noutput * resolution 1600x1000\ndefault_border none\n' > "$D/sway.conf"
	before=$(ls "$XDG_RUNTIME_DIR" | grep '^wayland-[0-9]*$' | sort)
	WLR_BACKENDS=headless WLR_RENDERER=pixman WLR_LIBINPUT_NO_DEVICES=1 sway -c "$D/sway.conf" > "$D/sway.log" 2>&1 &
	echo $! > "$D/sway.pid"
	W=""
	for _ in $(seq 50); do # the socket sway created = the one that wasn't there before
		W=$(comm -13 <(echo "$before") <(ls "$XDG_RUNTIME_DIR" | grep '^wayland-[0-9]*$' | sort) | head -1)
		[ -n "$W" ] && break; sleep 0.1
	done
	[ -n "$W" ] || { echo "sway did not open a Wayland socket; see $D/sway.log"; exit 1; }
	printf 'export WAYLAND_DISPLAY=%s\nexport DBUS_SESSION_BUS_ADDRESS=%q\nexport XDG_RUNTIME_DIR=%s\nexport GDK_BACKEND=wayland\n' "$W" "$DBUS_SESSION_BUS_ADDRESS" "$XDG_RUNTIME_DIR" > "$D/env"
	eval "$(envfile)"
	WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 opendeck > "$D/opendeck.log" 2>&1 &
	echo $! > "$D/opendeck.pid"
	echo "started: sway $(cat "$D/sway.pid"), opendeck $(cat "$D/opendeck.pid"), $W"
	;;
stop)
	for p in opendeck sway; do [ -f "$D/$p.pid" ] && kill "$(cat "$D/$p.pid")" 2>/dev/null; rm -f "$D/$p.pid"; done
	echo stopped
	;;
env) envfile ;;
shot)
	eval "$(envfile)"
	grim "${2:?file.png}" && echo "saved $2"
	;;
*) echo "usage: $0 start|stop|env|shot <file.png>"; exit 2 ;;
esac
