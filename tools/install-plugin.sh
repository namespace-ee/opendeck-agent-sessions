#!/bin/bash
# install-plugin: copies the built plugin into OpenDeck and reloads it.
#   tools/install-plugin.sh            install or update
#   tools/install-plugin.sh --remove   uninstall
# Build first (in plugin/: npm ci && npm run build) unless dist/ is already there.
# A copy, not a symlink: OpenDeck 2.14.2 runs a symlinked plugin but can't show its icons.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
uuid=ee.namespace.agent-sessions.sdPlugin
src="$here/../plugin/dist/$uuid"
if [ "$(uname)" = Darwin ]; then
	dest="$HOME/Library/Application Support/opendeck/plugins"; OD=(/Applications/OpenDeck.app/Contents/MacOS/opendeck)
elif [ -d "$HOME/.var/app/me.amankhanna.opendeck" ] && ! command -v opendeck >/dev/null; then
	dest="$HOME/.var/app/me.amankhanna.opendeck/config/opendeck/plugins"; OD=(flatpak run me.amankhanna.opendeck)
else
	dest="$HOME/.config/opendeck/plugins"; OD=(opendeck)
fi

if [ "${1:-}" = "--remove" ]; then
	rm -rf "${dest:?}/$uuid"; echo "removed $dest/$uuid (restart OpenDeck to unload it)"; exit 0
fi
[ -f "$src/manifest.json" ] || { echo "not built: $src missing (cd plugin && npm ci && npm run build)" >&2; exit 1; }
command -v node >/dev/null || { echo "node (>= 20) is required: OpenDeck runs the plugin with the system node" >&2; exit 1; }
mkdir -p "$dest"
rm -rf "${dest:?}/$uuid"
cp -r "$src" "$dest/$uuid"
echo "installed $dest/$uuid"
if pgrep -x opendeck >/dev/null; then
	if "${OD[@]}" --reload-plugin "$uuid" >/dev/null 2>&1; then echo "reloaded in the running OpenDeck"
	else echo "could not reach the running OpenDeck to reload; restart OpenDeck to load the new version"; fi
else
	echo "start OpenDeck to load it"
fi
