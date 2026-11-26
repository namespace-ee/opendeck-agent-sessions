#!/bin/bash
# virtual-deck: a software Stream Deck MK.2 (3×5) for OpenDeck, for working without a physical device.
#
#   virtual-deck.sh up            wait until OpenDeck runs, then register the virtual deck
#   virtual-deck.sh down          remove it
#   virtual-deck.sh press N       short press of key N (0..14, row by row)
#   virtual-deck.sh hold N [MS]   long press: hold key N for MS milliseconds (default 800)
#
# OpenDeck keeps no memory of the device: run `up` after every OpenDeck start (see docs/virtual-deck.md
# for an autostart entry). Actions you place on it are saved in OpenDeck's profile and come back on `up`.
# Settings via environment: DECK_ID (vd-mk2), DECK_ROWS (3), DECK_COLS (5), DECK_NAME, DECK_TYPE (0).
set -u
# Default: a Stream Deck MK.2 (3 rows × 5 keys, Elgato device type 0 = Stream Deck).
ID=${DECK_ID:-vd-mk2}          # no "." allowed; first 2 letters are the namespace, never "sd"
ROWS=${DECK_ROWS:-3}
COLS=${DECK_COLS:-5}
NAME=${DECK_NAME:-Stream Deck MK.2 (virtual)}
TYPE=${DECK_TYPE:-0}

if command -v opendeck >/dev/null; then
	OD=(opendeck)
elif command -v flatpak >/dev/null && flatpak info me.amankhanna.opendeck >/dev/null 2>&1; then
	OD=(flatpak run me.amankhanna.opendeck)
else
	echo "OpenDeck not found (neither 'opendeck' nor the Flatpak me.amankhanna.opendeck)" >&2; exit 1
fi

running() { pgrep -x opendeck >/dev/null; }

# Only send while OpenDeck runs: with no OpenDeck running, `opendeck --process-message` starts OpenDeck itself.
send() {
	running || { echo "OpenDeck is not running" >&2; exit 1; }
	local out rc
	# --foreground: without it, timeout moves opendeck out of the terminal's process group, where a GTK
	# app touching the tty gets stopped and the script hangs (and Ctrl+C can't reach it).
	out=$(timeout --foreground -k 2 10 "${OD[@]}" --process-message "$1" 2>&1 </dev/null); rc=$?
	if [ $rc -ne 0 ]; then
		echo "sending to OpenDeck failed (exit $rc):" >&2
		printf '%s\n' "$out" | grep -vE 'dbind-WARNING|MESA|libEGL' | tail -5 >&2
		exit 1
	fi
}

key() {
	[[ "${1:-}" =~ ^[0-9]+$ ]] && [ "$1" -lt $((ROWS * COLS)) ] || { echo "key must be 0..$((ROWS * COLS - 1))" >&2; exit 2; }
}

case "${1:-}" in
up)
	running || echo "waiting for an 'opendeck' process (up to 2 min)…" >&2
	for _ in $(seq 120); do running && break; sleep 1; done
	running || { echo "OpenDeck did not start within 2 minutes" >&2; exit 1; }
	sleep 3 # let OpenDeck finish starting before it accepts devices
	send "{\"event\":\"registerDevice\",\"payload\":{\"id\":\"$ID\",\"name\":\"$NAME\",\"rows\":$ROWS,\"columns\":$COLS,\"encoders\":0,\"type\":$TYPE}}"
	echo "registered $ID ($NAME)"
	;;
down)
	send "{\"event\":\"deregisterDevice\",\"payload\":\"$ID\"}"
	echo "removed $ID"
	;;
press)
	key "${2:-}"
	send "{\"event\":\"keyDown\",\"payload\":{\"device\":\"$ID\",\"position\":$2}}"
	sleep 0.1
	send "{\"event\":\"keyUp\",\"payload\":{\"device\":\"$ID\",\"position\":$2}}"
	;;
hold)
	key "${2:-}"
	ms=${3:-800}
	send "{\"event\":\"keyDown\",\"payload\":{\"device\":\"$ID\",\"position\":$2}}"
	sleep "$(awk "BEGIN{print $ms/1000}")"
	send "{\"event\":\"keyUp\",\"payload\":{\"device\":\"$ID\",\"position\":$2}}"
	;;
*)
	sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
