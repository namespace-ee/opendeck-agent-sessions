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

Within seconds the plugin finds your running sandboxes (`sbx ls`). In each one it starts one watcher
(`sbx exec -i <sandbox> bash ~/.local/share/opendeck-agent-sessions/watcher/env.sh`) that reports which agents
are there and follows them. The only thing it puts in a sandbox is that folder: the watcher's scripts, copied
in before each start. It starts nothing:
- **Claude Code:** the watcher watches the files under `/home/agent/.claude` that `claude agents` reads,
  and reads that list only when one of them changes in a way that matters. This needs Node in the
  sandbox. Without Node, it reads the list every 3 minutes. Background sessions (`claude --bg`) get keys.
- **Codex:** every interactive Codex session lives in Codex's own daemon, which `codex` starts. Once the
  watcher sees it answer, the plugin follows it through a second exec, `codex app-server proxy`, so every
  session gets a key: start `codex` in the sandbox and close the terminal whenever you like; the session
  keeps running. Until the first `codex` in a sandbox, the log says `codex=down`.

Each session that is working or blocked gets a key. A session that is already done, failed or stopped
when first seen gets no key (its finish time is unknown); it gets one if it works again. A session keeps
its key while it lives; after it has been done/failed/stopped/offline for X, the key is freed. (Codex
forgets a finished session a minute after its last window closes; the plugin keeps it for X anyway.)

Key colours: blue = working, yellow = blocked (waiting for an approval or an answer), green = done,
red = failed, dark red = stopped, grey = offline.

## This computer's sessions

The plugin also follows Claude Code and Codex on this computer, as one more environment called `local`,
with the same keys, colours and presses. A short press opens `claude attach <id>` or
`codex resume <id> --remote unix://` directly, without sbx. It needs sbx for nothing: without it, only
local sessions show. It runs one watcher (and, while a Codex daemon runs, `codex app-server proxy`) as
child processes of the plugin; they end with it, and are never stopped for idleness.

- **Agent not found** (log: `local/local: agents claude=absent`): OpenDeck started from the desktop may not
  have your shell's `PATH`. The plugin adds `~/.local/bin`, `~/.npm-global/bin`, `~/bin` and
  `/usr/local/bin`; for an agent installed elsewhere, link it into `~/.local/bin`.
- **Turn it off:** in the settings panel, untick **This computer** under *Show sessions from*.

## Sandbox lifetime

A sandbox stops about 30 s after its last `sbx exec` ends, and the plugin's watcher is an exec too (and the
Codex proxy, while Codex is up). So the
plugin decides, per sandbox and every list round, whether to keep watching it:

- **Never wakes a sandbox.** The watcher starts only in a sandbox `sbx ls` just reported running.
- **Watches every sandbox that is up anyway.** If anything else holds it (an attach window, a shell),
  the watcher stays, however long nothing works: stopping it would only blind the deck.
- **Holds a sandbox only while it matters.** It stops a sandbox's watcher (and Codex proxy) only when,
  for X, none of its sessions was working or blocked, and `sbx inspect <sandbox> --json` shows them as
  the only sessions. The sandbox then sleeps and its keys go offline. While an agent works they stay,
  even with every window closed: background sessions don't hold a sandbox, the plugin's execs do.
- **Never retries the Codex proxy on its own.** When it ends (the daemon was killed or restarted), the
  watcher checks the daemon again, and the proxy is reopened only once it answers.
- If the client count can't be read, it keeps watching.
- After such a stop, it watches again as soon as someone attaches, or `last_used_at` moves (an exec
  that came and went, e.g. `claude --bg` dispatched from a terminal). If the sandbox is still running
  90 s later with nobody on it, it doesn't sleep (e.g. detached, `sbx run -d`): the plugin watches it
  again and stops no more until it has been seen stopped.

The plugin log says why: `idle stop: no other client`, `kept past X: 2 other client(s)`, `re-armed: …`.

## Keys and windows

- Short press: focus the session's Konsole window, or open one attached to it. On a stopped (dark red)
  session it replaces the window, like a long press: the attach in a window opened before the stop is dead,
  and a fresh one resumes the session.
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
| Show sessions from: Docker sandboxes (sbx) | on | on/off |
| Show sessions from: This computer | on | on/off |
| Free key after (X), minutes | 30 | 1–1440 |
| Look for sandboxes every, seconds | 30 | 10–600 |
| Long press after, ms | 600 | 200–3000 |

Turning a source off frees its sessions' keys at once and stops following it (for sbx: no `sbx` call at
all, so its sandboxes can sleep); windows already open stay. Turned back on, it is followed again at once.

Changes apply at once and are saved in
`~/.config/opendeck/settings/dev.opendeck-agent-sessions.sdPlugin.json` (with the plugin's memory of
which session has which key). To reset that memory for development: quit OpenDeck, delete the file,
start OpenDeck.

## Logs and removal

Log: `~/.local/share/opendeck/logs/plugins/dev.opendeck-agent-sessions.sdPlugin.log` (start, sandbox
list, agent states per sandbox, sessions as `sbx/<sandbox>/<agent>`, session counts, errors).

The plugin leaves nothing in the sandboxes.
