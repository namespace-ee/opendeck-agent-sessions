#!/bin/bash
# Dev only (no pointer in the headless session): put our "Claude session" action on every key of the
# virtual deck by writing OpenDeck's profile file (format: OpenDeck 2.14.2 store/simplified_profile.rs).
# Run while OpenDeck is STOPPED; it would overwrite the file otherwise.
set -eu
DEV=${DECK_ID:-vd-mk2}; N=${DECK_KEYS:-15}
UUID=dev.opendeck-plasma-sbx-claude.sdPlugin
ACTION=dev.opendeck-plasma-sbx-claude.session
P=~/.config/opendeck/profiles/$DEV/Default.json
pgrep -x opendeck >/dev/null && { echo "stop OpenDeck first" >&2; exit 1; }
mkdir -p "$(dirname "$P")"
jq -n --arg uuid "$UUID" --arg action "$ACTION" --argjson n "$N" '
  def act: {name: "Claude session", uuid: $action, plugin: $uuid, tooltip: "", icon: "plugins/\($uuid)/icons/action",
            controllers: ["Keypad"], supported_in_multi_actions: false, property_inspector: "plugins/\($uuid)/pi/settings.html", states: [{image: "plugins/\($uuid)/icons/action"}]};
  {infobars: [], sliders: [],
   keys: [range(0; $n) | {action: act, context: "Keypad.\(.).0", states: [{image: "plugins/\($uuid)/icons/action"}],
                          current_state: 0, settings: {}, children: null}]}' > "$P"
echo "wrote $N instances to $P"
