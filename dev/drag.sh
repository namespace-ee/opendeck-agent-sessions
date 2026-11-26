#!/bin/bash
# Dev only: drag with sway's virtual pointer in the headless session. Usage: dev/drag.sh X1 Y1 X2 Y2
set -u
S=$(ls "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"/sway-ipc.*.sock | head -1)
m() { swaymsg -s "$S" "seat seat0 cursor $*" >/dev/null; }
m set "$1" "$2"; sleep 0.2
m press button1; sleep 0.2
dx=$(( ($3 - $1) / 10 )); dy=$(( ($4 - $2) / 10 ))
for _ in $(seq 10); do m move "$dx" "$dy"; sleep 0.05; done
m set "$3" "$4"; sleep 0.3
m release button1; sleep 0.3
