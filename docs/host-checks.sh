#!/bin/bash
# Host-side checks for the opendeck-sbx-claude-code design. Run on the laptop (not in a sandbox).
# Usage: ./host-checks.sh <running-sandbox-name> [stopped-sandbox-name]
# Opens a few short-lived Konsole windows; does not create, stop or remove sandboxes,
# except check 5 which only runs when you pass a stopped sandbox and confirm.
set -u
SB=${1:?running sandbox name}; STOPPED=${2:-}
hr(){ printf '\n=== %s\n' "$*"; }

hr "0. versions"
sbx version 2>/dev/null || sbx --version
plasmashell --version; kwin_wayland --version 2>/dev/null; konsole --version | tail -1
echo "XDG_SESSION_TYPE=$XDG_SESSION_TYPE"; command -v kdotool || echo "kdotool: not installed (optional)"

hr "1. sbx ls machine-readable schema"
timeout --foreground -k 2 5 sbx ls --format json | jq . || timeout --foreground -k 2 5 sbx ls --json | jq .
hr "1b. cost of 20 x sbx ls"
time (for i in $(seq 20); do timeout --foreground -k 2 5 sbx ls --format json >/dev/null; done)

hr "2. claude agents --json through sbx exec (latency)"
time timeout --foreground -k 5 20 sbx exec "$SB" claude agents --json --all </dev/null | jq -c '.[] | {id,name,state}'

hr "3. three concurrent long-running execs"
for i in 1 2 3; do timeout --foreground -k 5 20 sbx exec -i "$SB" sh -c 'echo start; sleep 15; echo end' & done; wait
echo "all three returned (look for 3x start/end above)"

hr "4. does a long exec keep the sandbox up past the 30 s idle stop?"
echo "Precondition: no other attach/exec/run session on $SB. Holding one exec for 90 s..."
timeout --foreground -k 5 100 sbx exec -i "$SB" sh -c 'sleep 90; echo still-here' ; timeout --foreground -k 2 5 sbx ls --format json | jq -c ".[] | select(.name==\"$SB\")"
echo "Now with no exec: wait 60 s and look again (expect stopped unless detached/-d or another client)."
sleep 60; timeout --foreground -k 2 5 sbx ls --format json | jq -c ".[] | select(.name==\"$SB\")"

if [ -n "$STOPPED" ]; then
  hr "5. does sbx exec wake a stopped sandbox? (expected: yes)"
  read -r -p "This will START $STOPPED. Continue? [y/N] " a
  [ "$a" = y ] && { timeout --foreground -k 2 5 sbx ls --format json | jq -c ".[] | select(.name==\"$STOPPED\")"; timeout --foreground -k 5 120 sbx exec "$STOPPED" true </dev/null; timeout --foreground -k 2 5 sbx ls --format json | jq -c ".[] | select(.name==\"$STOPPED\")"; }
fi

hr "6. konsole --separate PID == KWin window pid"
konsole --separate -p tabtitle="deck-test" -e sleep 60 & KP=$!; sleep 3
echo "spawned pid: $KP"
if command -v kdotool >/dev/null; then
  for w in $(kdotool search --class konsole); do echo "window $w pid=$(kdotool getwindowpid "$w")"; done
fi
cat > /tmp/deck-pid-test.js <<EOF
const ws = workspace.windowList().filter(w => w.pid === $KP);
print("deck-test: windows with pid $KP = " + ws.length + (ws.length ? " caption=" + ws[0].caption : ""));
if (ws.length) workspace.activeWindow = ws[0];
EOF
echo "7. Focus another app now (e.g. click a browser). Activating in 5 s..."; sleep 5
ID=$(qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript /tmp/deck-pid-test.js deck-pid-test 2>/dev/null || qdbus org.kde.KWin /Scripting org.kde.kwin.Scripting.loadScript /tmp/deck-pid-test.js deck-pid-test)
qdbus6 org.kde.KWin /Scripting/Script$ID org.kde.kwin.Script.run 2>/dev/null || qdbus org.kde.KWin /Scripting/Script$ID org.kde.kwin.Script.run
sleep 1; qdbus6 org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript deck-pid-test 2>/dev/null || qdbus org.kde.KWin /Scripting org.kde.kwin.Scripting.unloadScript deck-pid-test
journalctl --user -n 50 --no-pager 2>/dev/null | grep deck-test || echo "(script print() goes to the journal; check: journalctl --user -g deck-test)"
echo "Did the deck-test Konsole window come to the front and take focus? Also: is its title 'deck-test'?"

hr "8. suspend/resume (manual)"
cat <<EOF
  1) In one terminal: sbx exec -i $SB sh -c 'while :; do date; sleep 5; done'
  2) In the sandbox start a bg session doing a long task (claude --bg "count slowly to 300 with sleeps").
  3) systemctl suspend; wait 2 min; resume.
  Check: exec stream resumed (no gap error)? session still 'working' or 'failed' (API stream reset)?
EOF
