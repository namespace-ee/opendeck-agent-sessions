# Installing the plugin

Needs: OpenDeck 2.14+, Node ≥ 20 on the laptop (OpenDeck runs the plugin with the system `node`), `sbx` (for
sandboxes), and a terminal it can drive: on Linux Konsole with KWin (Plasma 6, `qdbus6`); on macOS Ghostty (1.3+),
iTerm2 or Terminal.app (see *macOS* below). In the sandboxes: Claude Code, Codex CLI (0.157+, logged in once per
sandbox with `codex login`), or both. For a deck without hardware see `virtual-deck.md`.

## Install or update

From OpenDeck's plugin store: **Plugins → Agent sessions → Install**. To update, install again.

From source:

```
/mnt/sandbox/deck/opendeck-agent-sessions/tools/install-plugin.sh
```

It copies the built plugin into OpenDeck's plugin folder (`~/.config/opendeck/plugins/` on Linux,
`~/Library/Application Support/opendeck/plugins/` on macOS) and reloads it in the running OpenDeck.
To rebuild first: `cd plugin && npm ci && npm run build`. Remove: `tools/install-plugin.sh --remove`.

First time: in OpenDeck's action list, drag **Agents → Agent session** onto every key you want in the
block. Keys fill row by row (top row left to right, then the next row).

**Updating and placed keys.** OpenDeck saves each key's action definition (name, icon, settings panel)
when the key is placed and never re-reads it. After an update that changes the action definition,
remove the Agent session keys and drag them on again. Ordinary updates (code, scripts, panel contents)
don't need this; the release notes say when it's needed. So far it was needed once: when the settings
panel was added.

## What happens

Within seconds the plugin finds your running sandboxes (`sbx events`). In each one it starts one watcher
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
child processes of the plugin; they end with it.

- **Agent not found** (log: `local/local: agents claude=absent`): OpenDeck started from the desktop may not
  have your shell's `PATH`. The plugin adds `~/.local/bin`, `~/.npm-global/bin`, `~/bin` and
  `/usr/local/bin`; for an agent installed elsewhere, link it into `~/.local/bin`.
- **Turn it off:** in the settings panel, untick **This computer** under *Show sessions from*.

## macOS

### First-time setup

1. **OpenDeck:** download `OpenDeck_<version>_aarch64.dmg` (Apple Silicon) or `_x64.dmg` (Intel) from
   [OpenDeck's releases](https://github.com/nekename/OpenDeck/releases/latest) and drag OpenDeck into Applications.
   It is not signed by a known developer: if macOS refuses to open it, open it anyway in System Settings →
   Privacy & Security (or right-click → Open on older macOS). Quit Elgato's Stream Deck app if it runs: only one
   program can drive the deck. Plug the deck in; OpenDeck shows it.
2. **Node ≥ 20:** `brew install node` (OpenDeck runs the plugin with `node` from PATH). On macOS 14 or older
   also `brew install jq` (macOS 15 and later include it): without it, this computer's sessions never show.
3. **Build and install the plugin:**
   ```
   git clone git@github.com:namespace-ee/opendeck-agent-sessions.git
   cd opendeck-agent-sessions/plugin && npm ci && npm run build && ../tools/install-plugin.sh
   ```
4. **Restart OpenDeck** (Quit from its menu, open it again). A newly installed plugin's actions show in OpenDeck's
   list only after a restart; updates don't need one.
5. **Place keys:** drag **Agents → Agent session** onto the keys you want (they fill row by row).
6. **Pick the terminal:** click one of those keys; in its settings, **Open sessions in**: Automatic or one of
   Ghostty, iTerm2 and Terminal.app that is installed.
7. **Permission:** macOS asks whether OpenDeck may control the terminal: Allow. It asks as soon as the plugin
   checks that terminal's windows, which is when OpenDeck starts while the terminal runs, or at the first press.
8. **Sessions:** only background Claude sessions get keys: start one with `claude --bg`, or press `<` in a running
   session. For Docker sandboxes, sign in once with `sbx login`.

Check the plugin's log in `~/Library/Logs/opendeck/OpenDeck.log` (lines tagged `[Agent sessions]`).

### How it behaves

The same plugin runs on macOS; only the windows differ. A short press opens the session in a new window of
**Ghostty** (1.3+, which added AppleScript), **iTerm2** or **Terminal.app**, a second press brings that window to
the front, a long press replaces it. Choose the terminal in the settings panel (**Open sessions in**). On
**Automatic** (the default) it is `DECK_TERMINAL` if set in OpenDeck's environment (`launchctl setenv DECK_TERMINAL
iterm`, then restart OpenDeck), else the first of these that is running, else the first installed. The log names
the one in use: `ui macos-<terminal>`. After a change, windows already open in the old terminal stay open but the
deck no longer tracks them: the next press opens the session in the new terminal.

- **Permission:** macOS asks whether OpenDeck may control the terminal (System Settings → Privacy & Security →
  Automation) the first time the plugin talks to it. Allow it; until then presses do nothing and the log says
  `osascript failed`.
- **Window title** follows the session (`<label> • <name> • <state>`). There is no taskbar attention on macOS: a
  blocked session shows only on its key.
- **Closing** (long press) stops the window's `claude attach` / `codex resume` / `sbx exec`, not the session; the
  window then closes (Terminal.app's is closed after it).
- **PATH:** OpenDeck and the terminals, started from the Dock or Finder, have a bare PATH. The plugin adds
  `~/.local/bin`, `/usr/local/bin` and `/opt/homebrew/bin` (where `sbx` installs with Homebrew) for everything it
  runs, and session windows get that PATH too.
- **bash 3.2:** the watcher runs with `/bin/bash` (3.2) unless a newer `bash` is on PATH. It works with 3.2, polling in
  whole seconds.

## Sandbox lifetime

A sandbox stops about 30 s after its last `sbx exec` ends, and the plugin's watcher is an exec too (and the
Codex proxy, while Codex is up). So:

- **Watches every running sandbox while any Agent session key is visible**, on any device. A sandbox
  the plugin watches doesn't sleep.
- **An Agent overview key** watches only its own sandbox (and only its agent's Codex proxy), while it is
  visible and the sandbox is running, to show how its agent is doing: that sandbox doesn't sleep either.
- **With no key visible** (deck unplugged, another profile or page), it stops every watcher, proxy and
  its `sbx events`, and sandboxes sleep on sbx's own rule. A key visible again: it lists them again and
  watches the running ones.
- **Never wakes a sandbox.** The watcher starts only in a sandbox `sbx events` reported running.
- **Never retries the Codex proxy on its own.** When it ends (the daemon was killed or restarted), the
  watcher checks the daemon again, and the proxy is reopened only once it answers.

The plugin log says when: `no key visible: stopping everything`, `a key is visible: watching`.

## Keys and windows

- Short press: focus the session's Konsole window, or open one attached to it. On an offline key too:
  that starts its sandbox if it was stopped, and brings the session back.
- Long press (hold ≥ 600 ms by default, acts on release): close that window and open a fresh attach.
- Hold 3 s: take the session off its key and close its window. A session that runs (working, blocked) is
  stopped first (`claude stop`, or for Codex its turn is interrupted), never removed: its conversation is kept,
  the overview key or `claude attach` / `codex resume` brings it back, and once it runs again it gets a key
  like any new session. Until it is seen stopped it stays off the deck; if the stop fails, it is put back at
  once. A done, failed, stopped or offline key is only taken off (an offline sandbox is not woken); it too comes
  back once its session runs again.
- Swap two keys: press two Agent session keys together (the second within the long-press time) and
  hold both for the long-press time. Their sessions swap places; onto an empty key, the session moves
  there. Released earlier, nothing happens. The new places stick like any other. Held past 3 s it is still a
  swap: neither key is taken off.
- Windows opened by the plugin are titled `<sandbox> • <session name> • <state>` and the title follows
  the session (state changes, `/rename`). While the session is blocked, the window's taskbar entry is
  highlighted without taking focus.
- The window runs `claude attach <id>` or `codex resume <id> --remote unix://` in the sandbox. Closing
  it leaves the session running, for both agents. To detach from inside: Claude, Ctrl+Z; Codex, Ctrl+C
  and pick **Run in background**. Careful: the Codex dialog highlights *Cancel task*, so Ctrl+C then
  Enter stops the turn.

## Agent overview keys

A second action, **Agents → Agent overview**: one key per place you work in. A press opens the agent's own
overview of its sessions there, `claude agents` (agent view) or `codex agents` (command center), in a
terminal window; from it you open, reply to, start or remove sessions. A session you bring back to work
from there gets an Agent session key again by the usual rules (working or blocked takes a free key).

- **Its own settings** (click the key): **Open in** (a sandbox, or this computer; *Other sandbox…* for
  one that isn't running yet), **Agent**, **Icon** (an SVG of at most 32 KB, e.g. your project's logo;
  *Use agent icon* goes back), **Show the number of sessions**, and for this computer a **Folder**.
  Everything else (terminal, long press, hosts) is shared with the session keys.
- **What it shows:** the sandbox name (or `local`) on top, the icon, the agent at the bottom. The
  background stays black unless something is wrong:
  - grey icon: the agent isn't running there (or the sandbox is stopped);
  - blue icon: it's running;
  - red: it crashed (its daemon died without cleaning up);
  - yellow: it runs but can't work as set up: not logged in.
- **Short press:** focus its window if it is open, else open one. Two keys with the same sandbox and
  agent share the window. A stopped sandbox is started by the press (`sbx exec`), and `codex agents`
  starts the Codex daemon if it isn't running.
- **Long press:** close that window and open a fresh one (on release).
- **Hold 3 s:** the key says *stopping…*, closes its window and stops the sandbox (`sbx stop`). On this
  computer it stops only the agent's daemon (`claude daemon stop --any`, `codex app-server daemon stop`);
  sessions keep their state. Nothing starts again until you press it.
- **The number** (top right, when turned on): the sessions that agent knows there, the same list as
  the session keys use (`claude agents --json --all`; Codex's loaded threads and those finished within
  X). Shown only while the agent is running.
- **Folder** (this computer): where the overview starts, and where Claude starts sessions you
  dispatch from it. Empty means your home folder, which Claude asks you to trust on every start (*Yes
  lasts for this session only*); pick a project folder you trust. In a sandbox the overview starts where
  `sbx exec` does.
- A host turned off under *Show sessions from* stops watching (the key shows grey), not the key: it
  still opens what it is set to.

## Settings

Click any Agent session key (or an Agent overview key, below its own settings); the panel has:

| Setting | Default | Range |
|---|---|---|
| Show sessions from: Docker sandboxes (sbx) | on | on/off |
| Show sessions from: This computer | on | on/off |
| Free key after (X), minutes | 30 | 1–1440 |
| Long press after, ms | 600 | 200–2500 (an older saved value above 2500 becomes 2500) |

Turning a source off frees its sessions' keys at once and stops following it (for sbx: no `sbx` call at
all, so its sandboxes can sleep); windows already open stay. Turned back on, it is followed again at once.

Changes apply at once and are saved in
`~/.config/opendeck/settings/ee.namespace.agent-sessions.sdPlugin.json` (with the plugin's memory of
which session has which key). To reset that memory for development: quit OpenDeck, delete the file,
start OpenDeck.

## Logs and removal

Log: `~/.local/share/opendeck/logs/plugins/ee.namespace.agent-sessions.sdPlugin.log` (start, sandbox
list, agent states per sandbox, sessions as `sbx/<sandbox>/<agent>`, session counts, errors).

The plugin leaves nothing in the sandboxes.
