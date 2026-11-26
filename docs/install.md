# Installing the plugin

Needs: OpenDeck 2.14+, Node ≥ 20 on the laptop (OpenDeck runs the plugin with the system `node`),
`sbx`, Konsole, KWin (Plasma 6, `qdbus6`). For a deck without hardware see `virtual-deck.md`.

## Install or update

```
/mnt/sandbox/deck/opendeck-plasma-sbx-claude/.claude/worktrees/build/tools/install-plugin.sh
```

It copies the built plugin into `~/.config/opendeck/plugins/` and reloads it in the running OpenDeck.
To rebuild first: `cd plugin && npm ci && npm run build`. Remove: `tools/install-plugin.sh --remove`.

First time: in OpenDeck's action list, drag **Claude → Claude session** onto every key you want in the
block. Keys fill row by row (top row left to right, then the next row).

**Updating and placed keys.** OpenDeck saves each key's action definition (name, icon, settings panel)
when the key is placed and never re-reads it. After an update that changes the action definition,
remove the Claude session keys and drag them on again. Ordinary updates (code, scripts, panel contents)
don't need this; the release notes say when it's needed. So far it was needed once: when the settings
panel was added.

## What happens

Within seconds the plugin finds your running sandboxes (`sbx ls`), and for each one:
- installs the nudge hooks into that sandbox's `/home/agent/.claude/settings.json`
  (merged, tagged `DECK_HOOK`, backup next to it as `settings.json.deck-backup`);
- starts one watcher (`sbx exec -i <sandbox> bash -c …`).

Each background session that is working or blocked gets a key. A session that is already done, failed
or stopped when first seen gets no key (its finish time is unknown); it gets one if it works again.
A session keeps its key while it lives; after it has been done/failed/stopped/offline for X, the key
is freed.

Key colours (label = the session's `state` from `claude agents --json --all`): blue = working,
yellow = blocked, green = done, red = failed, dark red = stopped, grey = offline.

## Keys and windows

- Short press: focus the session's Konsole window, or open one attached to it.
- Long press (hold ≥ 600 ms by default): close that window and open a fresh attach.
- Swap two keys: press two Claude session keys together (the second within the long-press time) and
  hold both for the long-press time. Their sessions swap places; onto an empty key, the session moves
  there. Released earlier, nothing happens. The new places stick like any other.
- Windows opened by the plugin are titled `<sandbox> • <session name> • <state>` and the title follows
  the session (state changes, `/rename`). While the session is blocked, the window's taskbar entry is
  highlighted without taking focus.

## Settings

Click any Claude session key; the panel below the deck has:

| Setting | Default | Range |
|---|---|---|
| Free key after (X), minutes | 30 | 1–1440 |
| Look for sandboxes every, seconds | 30 | 10–600 |
| Long press after, ms | 600 | 200–3000 |

Changes apply at once and are saved in
`~/.config/opendeck/settings/dev.opendeck-plasma-sbx-claude.sdPlugin.json` (with the plugin's memory of
which session has which key). To reset that memory for development: quit OpenDeck, delete the file,
start OpenDeck.

## Logs and removal

Log: `~/.local/share/opendeck/logs/plugins/dev.opendeck-plasma-sbx-claude.sdPlugin.log` (start, sandbox
list, hooks, watchers, session counts, errors).

The hooks stay in the sandboxes after removing the plugin; to remove them from one:
`sbx exec -i <sandbox> bash -c "$(cat watcher/install-hooks.sh)" install-hooks uninstall`.
