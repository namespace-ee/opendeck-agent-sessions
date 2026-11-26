#!/bin/bash
# Dev only: (re)start OpenDeck in the headless session with the plugin linked in, against local
# Claude sessions through the fake sbx (real claude), fake konsole/qdbus6. Hooks go to a throwaway
# settings file, never the real ~/.claude/settings.json.
# Usage: dev/opendeck-dev.sh   (run dev/headless-session.sh start first)
set -u
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
D=${DECK_DEV_DIR:-/tmp/deck-dev-$(id -u)}
eval "$("$here/headless-session.sh" env)"
uuid=dev.opendeck-plasma-sbx-claude.sdPlugin
# Copy, not symlink: OpenDeck 2.14.2 runs a symlinked plugin but can't serve its icons.
mkdir -p ~/.config/opendeck/plugins
rm -rf ~/.config/opendeck/plugins/$uuid
cp -r "$repo/plugin/dist/$uuid" ~/.config/opendeck/plugins/$uuid

[ -f "$D/opendeck.pid" ] && kill "$(cat "$D/opendeck.pid")" 2>/dev/null; sleep 1
export DECK_SBX="$here/fake/sbx" DECK_FAKE_REAL_CLAUDE=1 DECK_KONSOLE="$here/fake/konsole" DECK_QDBUS="$here/fake/qdbus6"
export DECK_FAKE_LOG="$D/fake.log" CLAUDE_SETTINGS="$D/claude-settings.json"
WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 nohup opendeck > "$D/opendeck.log" 2>&1 &
echo $! > "$D/opendeck.pid"
"$repo/tools/virtual-deck.sh" up
echo "hooks file for test sessions: $CLAUDE_SETTINGS  (claude --bg --settings \"$CLAUDE_SETTINGS\" ...)"
