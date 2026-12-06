# opendeck-agent-sessions: spec

2026-11-27. Was the Claude Doc "opendeck-plasma-sbx-claude"; this file replaces it.

## Goal

A block of OpenDeck keys (for example 2 rows × 5) shows the coding-agent sessions of every running Docker
sandbox and of this computer, one session per key: Claude Code background sessions and Codex sessions, side by side. A key shows
the session's state and, when pressed, focuses its window or opens one attached to it.

- Desk: Linux laptop, KDE Plasma 6 (KWin) on Wayland, Konsole, OpenDeck.
- Sandboxes: Docker Sandboxes (`sbx`) microVMs, user `agent`, with Claude Code (`claude --bg`, auto
  permission mode), Codex CLI 0.157+, or both. This computer: the same agents, optional; sbx optional too.

## Requirements

1. The placed keys of the action form a slot pool, read row by row.
2. Find running sandboxes, the agents installed in each, and their sessions, automatically.
3. A new session lands by sandbox name, then launch time; a shown session keeps its key while it lives,
   across plugin restarts.
4. An inactive session frees its key after a configurable time X.
5. Colour each key by state: working, blocked, done, failed, stopped; offline when its agent can't be followed.
6. Short press: focus the session's Konsole window, or open one attached to it.
7. Long press: replace that window with a fresh attach. Held 3 s: take the session off its key (stopping it if it
   runs; never removing it).
8. Push-based: changes arrive on long-lived execs, low CPU while idle.
9. Never wake a stopped sandbox; hold one up only while a session needs it.
10. Install nothing in a sandbox or on this computer, except the watcher's own scripts in a sandbox
    (`~/.local/share/opendeck-agent-sessions/watcher/`). Never put a script in a command's argv or on its stdin:
    scripts are files, run by path. Read state only through `sbx`, `claude agents --json --all`, the Codex
    app-server, and KWin/Konsole D-Bus.

Out of scope: approve/deny keys, SSH, dispatching sessions from the deck, cleaning up finished sessions
(`claude rm`), Codex Cloud tasks.

## Solution

Three kinds of adapter, each replaceable: a **host** lists environments and runs commands in them (`sbx`;
`local`, this computer),
an **agent** reports sessions in one environment (Claude, Codex), a **UI** shows a session's terminal
(Plasma 6: Konsole; macOS: Ghostty, iTerm2 or Terminal.app; see `docs/terminals.md`). The controller knows them only through their interfaces (`plugin/src/{hosts,agents,ui}/`).

```
laptop: OpenDeck ─ plugin ─┬─ sbx events --json sandbox.lifecycle (one, long-lived)
                           ├─ environment watcher: sbx exec -i <sandbox> bash ~/…/env.sh ──▶ sandbox
                           ├─ channel per stream agent while up: sbx exec -i <sandbox> codex app-server proxy
                           ├─ konsole --separate -e sbx exec -it <sandbox> <attach>
                           └─ local host: the same watcher and channels as plain child processes, attach without sbx
```

- **Local host** (`hosts/local.ts`): this computer as one more environment, `local`, always running.
  Commands run directly, with `~/.local/bin`,
  `~/.npm-global/bin`, `~/bin`, `/usr/local/bin`, `/opt/homebrew/bin` and Node's own directory added to `PATH`, since OpenDeck
  started from the desktop may not have the shell's. On by default. Without
  sbx (not installed, daemon down) the local host keeps working; the sbx error is logged once.

- **Hosts on and off** (settings panel, `settings.hosts`): each host can be turned off. Off, it is never
  followed or exec'd into, its watchers and channels stop for good, and its sessions' keys are freed at once
  (not shown offline); attach windows already open stay, unfollowed. Off at plugin start: its remembered
  keys are dropped before the first draw. Turned on, it is followed at once; like a plugin start, a
  session already done when first seen again gets no key.
- **Discovery:** one long-lived `sbx events --json sandbox.lifecycle`: a snapshot (a line per sandbox,
  then `sync`), then `created`/`started`/`stopped`/`deleted`. It ends when the daemon restarts; a new one
  starts 5 s later and its snapshot covers the gap. Until then every sandbox is `unknown` and gets no new
  exec: one on a stale `running` would wake a sandbox the restart stopped. It never starts a sandbox.
- **Environment watcher** (`watcher/env.sh`, which sources every agent's fragment `watcher/<agent>.sh` next
  to it; Claude's file notifier is `watcher/claude-notify.cjs`): run by path as `bash <dir>/env.sh`, one
  long-lived `sbx exec -i` per watched sandbox. On this computer `<dir>` is the plugin's own `watcher/`; in a
  sandbox it is `~/.local/share/opendeck-agent-sessions/watcher/`, which the sbx host refreshes before each
  watcher start (`sbx exec <sandbox> printenv HOME`, then a tar stream made on this computer into
  `sbx exec -i <sandbox> tar -x`; tar replaces files, so a running watcher keeps its own). It reports each agent as
  `absent`, `down` or `up` (on a change, and after a `probe <agent>` command from the plugin on its
  stdin) with each agent's health for the overview keys (`offline`, `online`, `crashed`, `problem`; see
  Overview keys), the sessions of line agents, and a heartbeat at least every 180 s; one silent for 2 × that + 30 s
  is replaced, after a 5 s backoff. It ends when its stdin (the plugin's pipe) closes, so a killed plugin
  leaves nothing awake. Agents installed later are picked up by its next check (every 2 s, no forks).
- **Line agent, Claude** (`watcher/claude.sh`): its sessions are `claude agents --json --all`, filtered to
  `kind == "background"`, printed when they change. A small Node notifier (inotify) watches the files that
  list is built from (`daemon/roster.json`, `jobs/<id>/state.json`, `sessions/<pid>.json`), ignores
  fields that churn while a session works, and nudges a read 0.1 s after a change. A safety read runs
  every 30 min; without Node, it reads every 180 s. Each read costs about 0.24 s CPU. Plain `--json`
  drops `stopped` sessions.
- **Stream agent, Codex** (`watcher/codex.sh`, `agents/codex.ts`): `up` while its daemon answers
  (`codex app-server daemon version`, probed when the socket appears or is newer than the last failed
  probe, and a dead one every 180 s). `codex` starts the daemon; the deck never does. While Codex is up
  the plugin opens a channel, `codex app-server proxy`, which relays the daemon's socket (WebSocket,
  JSON-RPC). The proxy notices its daemon going away only when written to, so the channel pings every
  15 s; when it ends, the plugin asks the watcher to `probe codex` and reopens the channel only once it
  reports `up` again. The daemon broadcasts `thread/started`, `thread/status/changed` and `thread/closed`
  to every client, never approval requests. The channel lists `thread/loaded/list` every 180 s. The daemon
  unloads a finished thread 60 s after its last client leaves, so the channel keeps it as done/failed for
  X. Details: `research/codex.md`.
- **CLI calls:** every short call is `timeout --foreground -k 2 <t> sbx …`. The CLI has no timeout, and
  plain `timeout` moved sbx out of the foreground process group, which hung it.

| Key | Claude `state` | Codex thread status |
| --- | --- | --- |
| working (blue) | `working` | `active` |
| blocked (yellow) | `blocked`: a prompt, a question, a reply it waits for, an expired login | `active` + `waitingOnApproval` / `waitingOnUserInput` |
| done (green) | `done` | `idle` |
| failed (red) | `failed` | `systemError`, or last turn `failed` |
| stopped (dark red) | `stopped` | unloaded while `active` |
| offline (grey) | watcher (or Codex channel) gone: sandbox stopped, hung, daemon down | same |

Keys show the raw state word ("blocked", not "needs you"); empty keys are black.

## Sandbox lifetime

A sandbox stops about 30 s after its last exec ends; background sessions don't count, and die with it.
The watcher and channels are execs, so a watched sandbox doesn't sleep:

- **Watch while a key is visible:** hosts are followed and every running environment watched while at
  least one session key is visible, on any device. Without one, only what visible overview keys point at
  is: their hosts followed, their environments watched (while running), their agents' channels open. With neither (unplugged,
  another profile or page), every watcher, channel and `sbx events` stops; until a host reports again,
  its environments are `unknown`. An overview key's open settings panel follows the enabled hosts (to
  list their environments) and watches nothing. One `reconcile` applies these rules whenever keys, their
  settings, panels or hosts change; nothing polls.
- **Never wake:** the watcher starts only in a sandbox reported `running` (`sbx exec` starts a stopped one).
- **Stopped:** nothing is started or stopped; its execs end with it.

## Slots and ordering

Slots are sticky: the sort decides where a new session lands and never moves one already shown.

- **Pool:** every placed key is one slot, ordered row by row from its coordinates.
- **Assignment:** sessions wanting a key are sorted by host, sandbox, then `startedAt`, and take the free
  slots in that order. Short of keys, blocked sessions go first.
- **First sight:** a session already done/failed/stopped when first seen gets no key (its finish time is
  unknown); it gets one if it works again.
- **Timeout X** (default 30 min): done, failed, stopped or offline for X frees the key; working and blocked
  never time out. Gone from the list (`claude rm`, Codex archive/delete) frees it at once. Essential: with
  `--all`, one sandbox listed 10 done sessions, each holding about 350 MB until `claude rm`.
- **Swap:** holding two keys together for the long-press time swaps their sessions (or moves one onto an
  empty key); the new places stick. Held past 3 s, still a swap: no key's own hold acts.
- **Taken off (held 3 s):** the session leaves its key; it always comes back once it runs again. One being stopped
  (it was working or blocked) is marked `dismissed` and gets no key while it is still reported live, so it can't
  come straight back before its stop shows; the mark goes once it is reported not live, or once its origin goes
  offline (no longer followed: whatever it reports when back, e.g. running again, counts). Its stop failing or doing nothing removes the mark at once: it is put back. Any other (done, failed,
  stopped, offline) is simply released. Either way, a released session that is working or blocked again (attached
  through the overview key, its sandbox started again) competes for a key like any other.
- **Persistence:** the session-id → slot map, and keys freed by X or taken off, live in the plugin's global
  settings.

## Key press and windows

One Konsole window per session, tracked by PID plus process start time, so a reused PID is never taken
for it. A long press is the escape hatch when a window has drifted. A window's handle is kept (in the global
settings) until the UI's refresh finds the window closed.

- **Short press:** if the window lives, a one-shot KWin script sets `workspace.activeWindow` to the
  window with that `pid`. Otherwise open `konsole --separate -p tabtitle=… -e sbx exec -it <sandbox>
  <attach>`: `claude attach <id>` or `codex resume <id> --remote unix://`. Offline keys too: `sbx exec` starts a
  stopped sandbox, `claude attach` reopens the session (verified), `codex` starts its daemon (research/codex.md L1).
  A press never alerts; a failed attach just closes its window.
- **Long press** (600 ms, acts on release, as the hold may still follow): close that window and open a fresh attach.
- **Held 3 s:** close the window and take the session off its key (see Slots). One that runs (working, blocked) is
  stopped, never removed: a line agent's `stopSessionArgv(id)` through the host's `exec` (`claude stop <id>`: the
  conversation is kept, `claude attach` resumes it), a stream agent's channel `stopSession(id)` (Codex:
  `thread/turns/list` for the latest turn, `turn/interrupt` if it is in progress; the thread stays, idle). A stop
  that fails, can't reach the session or finds nothing running puts it back on a key. Done, failed or stopped: only
  taken off. Offline: only taken off, as reaching it would wake its sandbox (requirement 9). Releasing after that
  opens nothing.
- **Title** `<sandbox> • <name> • <state>` follows the session through the window's D-Bus name
  `org.kde.konsole-<pid>`; while blocked, its taskbar entry asks for attention without taking focus.
- **Detach:** closing the window leaves the session running. Claude: Ctrl+Z ends the attach; `←` and
  `/exit` switch to agent view (a long press fixes it). Codex: Ctrl+C → *Run in background*; Ctrl+C then
  Enter cancels the turn.

Settings panel: X (1–1440 min), long press (200–2500 ms: below the 3 s hold, or a long press could never happen).
Saved values outside a range (e.g. a long press of 3000 ms from an older version) are brought into it at load.

## Overview keys

A second action (`ee.namespace.agent-sessions.overview`) for getting sessions back: rather than the deck
deciding which hidden sessions deserve a key, a key opens the agent's own overview, where you pick. A
session you reactivate there (reply, open) is working again and takes a free session key by the usual rules.

- **Target, per key:** host + environment, agent, `count` (show the bubble), a folder for this computer,
  and `icon` (a custom SVG document, ≤ 32 KB; empty = the agent's own, `icons/agents/<agent>.svg`). Kept in
  the key's own OpenDeck settings (the panel sends them; the plugin validates and stores them with
  `setSettings`). Everything else stays plugin-wide.
- **Look:** like a session key: where on top (`local` or the sandbox), the icon, the agent's name at the
  bottom. It shows the agent's health, never its sessions' states: black unless something is wrong. Icon
  grey = offline, blue = online; red background = crashed; yellow = problem (it answers but can't work as
  set up: not logged in). A one-colour icon (`currentColor`) is tinted; a coloured custom one keeps its
  colours while live, and is drawn grey (and dim on black) otherwise. The icon is drawn at its own aspect
  ratio in a 96 × 64 box (of the 144 px key) centred on the key, so a wide logo isn't shrunk to a square.
  The top and bottom rows sit symmetrically, as far from the key's top edge as from its bottom edge
  (measured in Liberation Sans, OpenDeck's default; the system's sans-serif may differ slightly). The
  renderer nests the SVG with its
  `viewBox` and root paint attributes. `core/svg.ts` reads it for both the validation and the renderer, and
  drops scripts, handlers, external links and url()s: a best-effort filter, not a sanitiser, safe enough
  because a key image is shown as an image.
- **Health** (the watcher's, per agent; reported only when it changes): the agent's harness, Claude's
  supervisor (`claude daemon`, on demand) or Codex's daemon. `online`: it runs (Claude:
  `daemon.status.json` names a live pid with the start time it recorded, read without forking; Codex: the
  watcher's `up`). `crashed`: it went away without cleaning up (status file or socket left, nothing
  answering) after this watcher saw it online. A clean exit (idle, `daemon stop`) removes both, so it is
  `offline`; traces from before the watcher started (e.g. the sandbox stopped under the daemon) are
  `offline` too. `problem`: not logged in (`claude auth status`, `codex login status`), asked only once the
  plugin sends `health <agent>` (an overview key shows that agent there), then when the health changes
  and every 30 min. The key is `offline` while that isn't current: environment not running, no watcher,
  host turned off. Every visible overview key watches its running environment (so that sandbox doesn't
  sleep); a stopped one is never woken.
- **Command:** the agent adapter's `overviewArgv()` in the host's `interactiveArgv`: `claude agents`, or
  `codex agents` (daemon mode without `--remote`: it starts the daemon, which then stays up, so the watcher
  reports Codex up). In the folder, if set, else home.
- **Window:** one per target, in the same window map as the session windows (`windows`, key
  `overview:<host>/<env>/<agent>`), through the same focus-or-open path.
- **Presses:** the session keys' gestures. Short: focus the window, else open it. Long
  (held `longPressMs`; acts on release, as the hold may still follow): close it and open a fresh one. Held 3 s: the key says `stopping…`, closes the window, and stops the target: the
  host's `stop` (sbx: `sbx stop <sandbox>`, which ends everything in it), or where the host can't stop its
  environment (this computer) only the agent's harness (the host's `exec` of `stopArgv()`: `claude daemon stop --any`, as plain
  `daemon stop` refuses an on-demand supervisor; `codex app-server daemon stop`). Releasing after that opens
  nothing; nothing restarts until a press. Overview keys take no part in two-key swaps.
- **Bubble:** the number of sessions the agent knows there (the same snapshot the session keys use), only
  while it is online. In a fixed place, top right over the icon, like an app badge: it may cover a corner of
  the icon, and the icon never moves or shrinks to make room for it.

Measured with the real agents (Claude Code 2.1.334, Codex CLI 0.172.0): `claude agents` lists the same
sessions as `claude agents --json --all` (background), and asks to trust its working directory unless
trusted, every time for `$HOME`; `codex agents` brings the daemon up and leaves it running, and shows
Codex's own update prompt first when a newer version is out. `plugin/test/e2e-real-overview.test.ts`
(opt-in) drives both through a pty. Stops and crashes were measured in throwaway homes (Claude Code
2.1.335, Codex CLI 0.172.0): Claude's supervisor exits ~10 s after its last client when no background
session runs, removing `daemon.status.json` and its socket directory; SIGKILL leaves the file (a dead
`supervisorPid`), a socket that refuses connections, and orphan workers, and nothing restarts it until a
client does. Codex's clean stop removes its socket and `app-server-daemon/daemon.pid`; SIGKILL leaves both,
and `daemon version` fails with "Connection refused".

## Verified and open

Tested live with Claude Code 2.1.332, Codex CLI 0.172.0, sbx v0.50.0, Plasma/KWin 6.7.5 and Konsole
26.08.1 on Wayland.

**Verified**

- `sbx events --json sandbox.lifecycle`: snapshot then changes, including the idle auto-stop; no event
  for an exec into a running sandbox; exits 0 on a daemon restart (docs/research/host-side.md §8).
  `sbx exec` on a stopped sandbox starts it.
- Unplugging the deck keeps the plugin and its watchers running (docs/research/opendeck.md).
- Sessions of both agents keep running with no client; 3 concurrent long-lived execs work.
- `claude agents --json --all` through `sbx exec`: 0.72 s.
- Codex: broadcast status events, `waitingOnApproval` survives the client leaving, `resume` re-delivers a
  pending approval, unload after exactly 60 s. `codex` starts the daemon itself, from no socket and from
  a dead one; the watcher reports it up when it answers, and a killed daemon ends the channel within
  15 s without a retry loop.
- KWin window `pid` equals the `konsole --separate` PID; the KWin script raises it over a focused
  browser with keyboard focus; D-Bus titles and `demandsAttention` work.

**Open**

- [ ] Suspend and resume: do the execs' streams resume, and does a working session survive?
- [ ] Focus over a fullscreen app (reports of it failing on Plasma 6.7).
- [ ] Overflow: with more live sessions than keys, show "+N waiting" on the last key (not drawn yet).
- [ ] Two-key swap through real hardware.
- [ ] Codex daemon self-update (`in_app_updates`) may interrupt running work.
- [ ] Session key held 3 s against the real agents: `claude stop <id>` shows the session `stopped` (its help says so);
  Codex `turn/interrupt` from a client that never subscribed to the thread (schema checked on 0.172, fake daemon only).

Evidence: `FINDINGS.md`, `research/` (`host-side.md`, `codex.md`, `opendeck.md`) and `experiments/`.
