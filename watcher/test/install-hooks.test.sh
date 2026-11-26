#!/bin/bash
# Tests install-hooks.sh against a throwaway HOME. Usage: watcher/test/install-hooks.test.sh
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2] want [$3]"; fail=1; fi; }
I() { HOME=$T bash -c "$(cat "$HERE/install-hooks.sh")" install-hooks "$@"; }
S=$T/.claude/settings.json

mkdir -p "$T/.claude"
printf '{"theme":"auto","hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"echo mine"}]}]}}' > "$S"

check "status before"       "$(I status)"    '{"ok":true,"installed":false}'
check "install"             "$(I install)"   '{"ok":true,"changed":true}'
check "install is idempotent" "$(I install)" '{"ok":true,"changed":false}'
check "status after"        "$(I status)"    '{"ok":true,"installed":true}'
check "other settings kept" "$(jq -r .theme "$S")" "auto"
check "user's Stop hook kept, ours added" "$(jq -c '[.hooks.Stop[].hooks[0].command | test("DECK_HOOK")]' "$S")" "[false,true]"
check "8 events hooked"     "$(jq '.hooks | keys | length' "$S")" "8"
check "backup written"      "$(jq -r .theme "$S.deck-backup")" "auto"

C=$(jq -r '.hooks.Stop[1].hooks[0].command' "$S")
echo '{"x":1}' | DECK_FIFO=$T/deck-watch.fifo sh -c "$C"
check "hook exits 0 with no watcher" "$?" "0"

mkfifo "$T/deck-watch.fifo"
exec 3<>"$T/deck-watch.fifo" # stands in for the watcher holding the FIFO
echo '{"x":1}' | DECK_FIFO=$T/deck-watch.fifo sh -c "$C"
read -r -t 2 -u 3 _ && got=nudged || got=silent
check "hook nudges the watcher" "$got" "nudged"
exec 3>&-

start=$(date +%s%N)
echo '{}' | DECK_FIFO=$T/deck-watch.fifo sh -c "$C" # FIFO exists but nobody holds it: must not hang
ms=$(( ($(date +%s%N) - start) / 1000000 ))
check "hook gives up within ~1 s when the FIFO has no reader" "$([ $ms -lt 1500 ] && echo yes || echo "no (${ms} ms)")" "yes"

check "uninstall"           "$(I uninstall)" '{"ok":true,"changed":true}'
check "only our hooks removed" "$(jq -c . "$S")" '{"theme":"auto","hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"echo mine"}]}]}}'

echo '[1,2]' > "$S"
check "refuses a non-object settings file" "$(I install | jq -r .ok)" "false"
check "non-object left unchanged" "$(cat "$S")" "[1,2]"

rm -f "$S"
check "creates settings when missing" "$(I install | jq -r .changed)" "true"
exit $fail
