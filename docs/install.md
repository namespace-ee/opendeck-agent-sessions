# Installing the plugin (first version)

Needs: OpenDeck 2.14+, Node ≥ 20 on the laptop (OpenDeck runs the plugin with the system `node`),
`sbx`, Konsole, KWin (Plasma 6, `qdbus6`). For a deck without hardware see `virtual-deck.md`.

1. Install (copies the built plugin into OpenDeck and reloads it):
   ```
   /mnt/sandbox/deck/opendeck-plasma-sbx-claude/.claude/worktrees/build/tools/install-plugin.sh
   ```
   To rebuild first: `cd plugin && npm ci && npm run build`.
2. In OpenDeck, the action list now has **Claude → Claude session**. Drag it onto every key you want
   in the block (e.g. all 10 keys of the virtual 2×5). Keys fill row by row.
3. Within ~30 s the plugin finds your running sandboxes (`sbx ls`), and for each one:
   - installs the nudge hooks into that sandbox's `/home/agent/.claude/settings.json`
     (merged, tagged `DECK_HOOK`, backup next to it as `settings.json.deck-backup`);
   - starts one watcher (`sbx exec -i <sandbox> bash -c …`).
   Then each background session gets a key.

Keys: blue = working, yellow = needs you, green = done, red = failed, dark red = stopped,
grey = offline. Short press: focus the session's Konsole window, or open one attached to it.
Long press (hold ≥ 600 ms): close that window and open a fresh attach.

Settings: there is no settings screen yet. Defaults: X = 30 min, `sbx ls` every 30 s, long press
600 ms. They live in `~/.config/opendeck/settings/dev.opendeck-plasma-sbx-claude.sdPlugin.json`
under `settings`.

Logs: `~/.local/share/opendeck/logs/plugins/dev.opendeck-plasma-sbx-claude.sdPlugin.log`.

Remove: `tools/install-plugin.sh --remove`. Hooks stay in the sandboxes; to remove them there:
`sbx exec -i <sandbox> bash -c "$(cat watcher/install-hooks.sh)" install-hooks uninstall`.
