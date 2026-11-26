#!/bin/bash
# install-hooks: merges the deck's nudge hooks into ~/.claude/settings.json inside a sandbox.
# Started by the plugin as:  sbx exec -i <sandbox> bash -c "$(cat install-hooks.sh)" install-hooks [install|uninstall|status]
# Idempotent. Our hook entries are recognised by the marker DECK_HOOK in their command;
# every other setting and hook is left untouched. Running sessions pick the hooks up on their next turn.
set -eu
MODE="${1:-install}"
SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"
EVENTS='["SessionStart","SessionEnd","UserPromptSubmit","PermissionRequest","PostToolUse","Notification","Stop","StopFailure"]'
# One line, no file in the sandbox. Never blocks the session, always exits 0.
CMD=': DECK_HOOK; cat >/dev/null; f="${DECK_FIFO:-/tmp/deck-watch-$(id -u).fifo}"; [ -p "$f" ] && timeout 1 sh -c '"'"'printf "\\n" > "$1"'"'"' _ "$f" 2>/dev/null; exit 0'

command -v jq >/dev/null || { echo '{"ok":false,"error":"jq missing"}'; exit 1; }
mkdir -p "$(dirname "$SETTINGS")"
[ -s "$SETTINGS" ] || echo '{}' > "$SETTINGS"
jq -e 'type=="object"' "$SETTINGS" >/dev/null 2>&1 || { echo '{"ok":false,"error":"settings.json is not a JSON object; left unchanged"}'; exit 1; }

STRIP='.hooks = ((.hooks // {}) | with_entries(.value |= map(select(((.hooks // []) | map(.command // "") | any(test("DECK_HOOK"))) | not)) | select(.value | length > 0))) | if (.hooks | length) == 0 then del(.hooks) else . end'

case "$MODE" in
status)
	jq -c --argjson ev "$EVENTS" '{ok:true, installed: [ $ev[] as $e | (.hooks[$e] // []) | map(.hooks[]?.command // "") | any(test("DECK_HOOK")) ] | all}' "$SETTINGS"
	exit 0 ;;
install)
	FILTER="$STRIP | reduce \$ev[] as \$e (.; .hooks[\$e] += [{matcher: \"\", hooks: [{type: \"command\", command: \$cmd, timeout: 5}]}])" ;;
uninstall)
	FILTER="$STRIP" ;;
*) echo '{"ok":false,"error":"usage: install|uninstall|status"}'; exit 2 ;;
esac

tmp=$(mktemp "$SETTINGS.deck.XXXXXX")
jq --indent 2 --argjson ev "$EVENTS" --arg cmd "$CMD" "$FILTER" "$SETTINGS" > "$tmp"
if cmp -s "$tmp" "$SETTINGS"; then rm -f "$tmp"; echo '{"ok":true,"changed":false}'; exit 0; fi
cp -p "$SETTINGS" "$SETTINGS.deck-backup"
mv "$tmp" "$SETTINGS"
echo '{"ok":true,"changed":true}'
