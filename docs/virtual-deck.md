# Virtual deck: OpenDeck without a physical device

A software Stream Deck MK.2 (3 rows × 5 keys) that OpenDeck shows and drives like a real one. Tested with OpenDeck 2.14.2 on a
headless Wayland session (2026-11-26): the deck appears, can be removed and re-added, and is gone after an
OpenDeck restart until registered again.

## Setup (once)

1. Install the script:
   ```
   install -m 755 /mnt/sandbox/deck/opendeck-plasma-sbx-claude/.claude/worktrees/build/tools/virtual-deck.sh ~/.local/bin/virtual-deck
   ```
2. Start OpenDeck as usual, then:
   ```
   virtual-deck up
   ```
   "Stream Deck MK.2 (virtual)" appears in OpenDeck's device list (top left).
3. Optional, register it automatically at login: create `~/.config/autostart/virtual-deck.desktop`:
   ```
   [Desktop Entry]
   Type=Application
   Name=OpenDeck virtual deck
   Exec=sh -c "$HOME/.local/bin/virtual-deck up"
   X-KDE-autostart-phase=2
   ```
   `up` waits up to 2 minutes for OpenDeck to start, so it works with OpenDeck's own autostart.

## Daily use

| Command | Does |
|---|---|
| `virtual-deck up` | Registers the deck. Needed after every OpenDeck start. |
| `virtual-deck down` | Removes it. |
| `virtual-deck press N` | Short press of key N. |
| `virtual-deck hold N [MS]` | Long press: holds key N for MS ms (default 800). |

Keys are numbered row by row: 0–4 top, 5–9 middle, 10–14 bottom.
You can also double-click a key in the OpenDeck window for a short press. That is a fixed 100 ms press,
so it can't do a long press; use `hold` for that.

Actions you place on the virtual deck are saved in OpenDeck's profile
(`~/.config/opendeck/profiles/vd-mk2/`) and come back after `virtual-deck up`.

## Notes

- Only run the commands while OpenDeck is running. If it isn't, `opendeck --process-message` starts
  OpenDeck itself instead of sending the message; the script refuses rather than doing that.
- Works with a normal install (`opendeck` on PATH) and with the Flatpak (`me.amankhanna.opendeck`).
- Size and name: `DECK_ROWS`, `DECK_COLS`, `DECK_NAME`, `DECK_ID` environment variables. The id must
  not contain `.` and must not start with `sd`.
