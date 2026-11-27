# Installing the plugin

Needs: OpenDeck 2.14+, Node ≥ 20 on the laptop (OpenDeck runs the plugin with the system `node`),
`sbx`, Konsole, KWin (Plasma 6, `qdbus6`). In the sandboxes: Claude Code, Codex CLI (0.157+, logged in
once per sandbox with `codex login`), or both. For a deck without hardware see `virtual-deck.md`.

## Install or update

```
/mnt/sandbox/deck/opendeck-agent-sessions/tools/install-plugin.sh
```

It copies the built plugin into `~/.config/opendeck/plugins/` and reloads it in the running OpenDeck.
To rebuild first: `cd plugin && npm ci && npm run build`. Remove: `tools/install-plugin.sh --remove`.

First time: in OpenDeck's action list, drag **Agents → Agent session** onto every key you want in the
block. Keys fill row by row (top row left to right, then the next row).

**Updating and placed keys.** OpenDeck saves each key's action definition (name, icon, settings panel)
when the key is placed and never re-reads it. After an update that changes the action definition,
remove the Agent session keys and drag them on again. Ordinary updates (code, scripts, panel contents)
don't need this; the release notes say when it's needed. So far it was needed once: when the settings
panel was added.

## What happens

Within seconds the plugin finds your running sandboxes (`sbx ls`). In each one it checks which agents
are installed (one `sbx exec`, again after the sandbox restarts) and starts a feed per agent:
- **Claude Code:** installs nothing. It starts one watcher (`sbx exec -i <sandbox> bash -c …`) that
  watches the files under `/home/agent/.claude` that `claude agents` reads, and reads that list only
  when one of them changes in a way that matters. This needs Node in the sandbox. Without Node, it
  reads the list every 3 minutes. Background sessions (`claude --bg`) get keys. Earlier versions
  installed nudge hooks (tagged `DECK_HOOK`) into `settings.json`; the plugin now removes them and
  keeps everything else.
- **Codex:** installs and starts nothing. Every interactive Codex session lives in Codex's own daemon,
  which `codex` starts. The plugin waits for it (`sbx exec -i <sandbox> bash -c …`, a socket check every
  2 s) and then follows it through `codex app-server proxy`, so every session gets a key: start `codex`
  in the sandbox and close the terminal whenever you like; the session keeps running. Until the first
  `codex` in a sandbox, the log says `waiting for the Codex daemon`.

Each session that is working or blocked gets a key. A session that is already done, failed or stopped
when first seen gets no key (its finish time is unknown); it gets one if it works again. A session keeps
its key while it lives; after it has been done/failed/stopped/offline for X, the key is freed. (Codex
forgets a finished session a minute after its last window closes; the plugin keeps it for X anyway.)

Key colours: blue = working, yellow = blocked (waiting for an approval or an answer), green = done,
red = failed, dark red = stopped, grey = offline.

## Sandbox lifetime

A sandbox stops about 30 s after its last `sbx exec` ends, and the plugin's feeds are execs too. So the
plugin decides, per sandbox and every list round, whether to keep watching it:

- **Never wakes a sandbox.** Feeds start only in a sandbox `sbx ls` just reported running.
- **Watches every sandbox that is up anyway.** If anything else holds it (an attach window, a shell),
  the feeds stay, however long nothing works: stopping them would only blind the deck.
- **Holds a sandbox only while it matters.** It stops a sandbox's feeds only when, for X, none of its
  sessions was working or blocked, and `sbx inspect <sandbox> --json` shows the feeds as the only
  sessions. The sandbox then sleeps and its keys go offline. While an agent works the feeds stay, even
  with every window closed: background sessions don't hold a sandbox, the feeds do.
- If the client count can't be read, it keeps watching.
- After such a stop, it watches again as soon as someone attaches, or `last_used_at` moves (an exec
  that came and went, e.g. `claude --bg` dispatched from a terminal). If the sandbox is still running
  90 s later with nobody on it, it doesn't sleep (e.g. detached, `sbx run -d`): the plugin watches it
  again and stops no more until it has been seen stopped.

The plugin log says why: `idle stop: no other client`, `kept past X: 2 other client(s)`, `re-armed: …`.

## Keys and windows

- Short press: focus the session's Konsole window, or open one attached to it.
- Long press (hold ≥ 600 ms by default): close that window and open a fresh attach.
- Swap two keys: press two Agent session keys together (the second within the long-press time) and
  hold both for the long-press time. Their sessions swap places; onto an empty key, the session moves
  there. Released earlier, nothing happens. The new places stick like any other.
- Windows opened by the plugin are titled `<sandbox> • <session name> • <state>` and the title follows
  the session (state changes, `/rename`). While the session is blocked, the window's taskbar entry is
  highlighted without taking focus.
- The window runs `claude attach <id>` or `codex resume <id> --remote unix://` in the sandbox. Closing
  it leaves the session running, for both agents. To detach from inside: Claude, Ctrl+Z; Codex, Ctrl+C
  and pick **Run in background**. Careful: the Codex dialog highlights *Cancel task*, so Ctrl+C then
  Enter stops the turn.

## Settings

Click any Agent session key; the panel below the deck has:

| Setting | Default | Range |
|---|---|---|
| Free key after (X), minutes | 30 | 1–1440 |
| Look for sandboxes every, seconds | 30 | 10–600 |
| Long press after, ms | 600 | 200–3000 |

Changes apply at once and are saved in
`~/.config/opendeck/settings/dev.opendeck-agent-sessions.sdPlugin.json` (with the plugin's memory of
which session has which key). To reset that memory for development: quit OpenDeck, delete the file,
start OpenDeck.

## Logs and removal

Log: `~/.local/share/opendeck/logs/plugins/dev.opendeck-agent-sessions.sdPlugin.log` (start, sandbox
list, agents found per sandbox, hooks, feeds as `sbx/<sandbox>/<agent>`, session counts, errors).

The plugin leaves nothing in the sandboxes. Hooks an earlier version installed are removed the next
time the plugin connects; to remove them by hand:
`sbx exec -i <sandbox> bash -c "$(cat watcher/install-hooks.sh)" install-hooks uninstall`.
