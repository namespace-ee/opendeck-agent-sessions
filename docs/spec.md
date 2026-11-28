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
6. Short press: focus the session's Konsole window, or open one attached to it (on a stopped session, replace its window).
7. Long press: replace that window with a fresh attach.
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
(Plasma 6). The controller knows them only through their interfaces (`plugin/src/{hosts,agents,ui}/`).

```
laptop: OpenDeck ─ plugin ─┬─ sbx ls / inspect (every 30 s)
                           ├─ environment watcher: sbx exec -i <sandbox> bash ~/…/env.sh ──▶ sandbox
                           ├─ channel per stream agent while up: sbx exec -i <sandbox> codex app-server proxy
                           ├─ konsole --separate -e sbx exec -it <sandbox> <attach>
                           └─ local host: the same watcher and channels as plain child processes, attach without sbx
```

- **Local host** (`hosts/local.ts`): this computer as one more environment, `local`, always running and
  never stopped for idleness (nothing sleeps). Commands run directly, with `~/.local/bin`,
  `~/.npm-global/bin`, `~/bin`, `/usr/local/bin` and Node's own directory added to `PATH`, since OpenDeck
  started from the desktop may not have the shell's. On by default. Without
  sbx (not installed, daemon down) the local host keeps working; the sbx error is logged once.

- **Hosts on and off** (settings panel, `settings.hosts`): each host can be turned off. Off, it is never
  listed or exec'd into, its watchers and channels stop for good, and its sessions' keys are freed at once
  (not shown offline); attach windows already open stay, unfollowed. Off at plugin start: its remembered
  keys are dropped before the first draw. Turned on, it is listed at once; like a plugin start, that keeps
  each running sandbox watched for up to X, and a session already done when first seen again gets no key.
- **Discovery:** `sbx ls --format json` every 30 s, only to find running sandboxes; it never starts one.
- **Environment watcher** (`watcher/env.sh`, which sources every agent's fragment `watcher/<agent>.sh` next
  to it; Claude's file notifier is `watcher/claude-notify.cjs`): run by path as `bash <dir>/env.sh`, one
  long-lived `sbx exec -i` per watched sandbox. On this computer `<dir>` is the plugin's own `watcher/`; in a
  sandbox it is `~/.local/share/opendeck-agent-sessions/watcher/`, which the sbx host refreshes before each
  watcher start (`sbx exec <sandbox> printenv HOME`, then a tar stream made on this computer into
  `sbx exec -i <sandbox> tar -x`; tar replaces files, so a running watcher keeps its own). It reports each agent as
  `absent`, `down` or `up` (on a change, and after a `probe <agent>` command from the plugin on its
  stdin), the sessions of line agents, and a heartbeat at least every 180 s; one silent for 2 × that + 30 s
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
The watcher and channels are execs, so the deck decides per sandbox, every round (`core/lifetime.ts`):

- **Never wake:** the watcher starts only in a sandbox just listed `running` (`sbx exec` starts a stopped one).
- **Watch what is up anyway:** if anything else holds it (an attach window, a shell), the watcher stays.
- **Idle stop:** the watcher and channels stop only after X with no working or blocked session, and when
  `sbx inspect <sandbox> --json` → `sessions` shows them as its only clients (1, or 2 while Codex is up). Count unknown: keep watching.
- **Re-arm:** after an idle stop, watch again when someone attaches or `last_used_at` moves. A sandbox
  still running 90 s later with nobody on it doesn't sleep (`sbx run -d`): watch it, no more idle stops
  until it is seen stopped.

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
  empty key); the new places stick.
- **Persistence:** the session-id → slot map, and keys freed by X, live in the plugin's global settings.

## Key press and windows

One Konsole window per session, tracked by PID plus process start time, so a reused PID is never taken
for it. A long press is the escape hatch when a window has drifted.

- **Short press:** if the window lives, a one-shot KWin script sets `workspace.activeWindow` to the
  window with that `pid`. Otherwise open `konsole --separate -p tabtitle=… -e sbx exec -it <sandbox>
  <attach>`: `claude attach <id>` or `codex resume <id> --remote unix://`. Offline keys only flash.
  On a **stopped** session a live window is replaced, as by a long press: its attach client outlived the
  agent (`claude daemon stop` leaves `claude attach` running, hung, never reconnecting), and a fresh
  attach is what resumes the session.
- **Long press** (600 ms): close that window and open a fresh attach.
- **Title** `<sandbox> • <name> • <state>` follows the session through the window's D-Bus name
  `org.kde.konsole-<pid>`; while blocked, its taskbar entry asks for attention without taking focus.
- **Detach:** closing the window leaves the session running. Claude: Ctrl+Z ends the attach; `←` and
  `/exit` switch to agent view (a long press fixes it). Codex: Ctrl+C → *Run in background*; Ctrl+C then
  Enter cancels the turn.

Settings panel: X (1–1440 min), list interval (10–600 s), long press (200–3000 ms).

## Verified and open

Tested live with Claude Code 2.1.332, Codex CLI 0.172.0, sbx v0.50.0, Plasma/KWin 6.7.5 and Konsole
26.08.1 on Wayland.

**Verified**

- `sbx ls --format json`: `name`, `id`, `agent`, `status`, `last_used_at`, `workspaces[]`, `created_at`;
  about 0.44 s and 0.24 s CPU; never starts a sandbox. `sbx exec` on a stopped one starts it.
- `sbx inspect --json` → `sessions` matches the `sbx exec` processes on the laptop.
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

Evidence: `FINDINGS.md`, `research/` (`host-side.md`, `codex.md`, `opendeck.md`) and `experiments/`.
