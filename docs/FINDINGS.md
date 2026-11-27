# opendeck-sbx-claude-code — design check (2026-11-26)

> Historical: the first design check. Hooks, `watcher/deck-watch.sh` and per-agent feeds it mentions are
> gone; the current design is in `spec.md`.

Verdict: **the design holds, with four required changes** (marked ⚠). Tested live inside sandbox `deck`
(Claude Code 2.1.332) for everything in-sandbox; host-side items come from docs/source research
(`research/host-side.md`) and still need `./host-checks.sh` on the laptop.

## Open questions from the spec

| # | Question | Answer | How known |
|---|----------|--------|-----------|
| 1 | Which hooks fire for bg sessions; do `agent_needs_input` / `agent_completed` fire with agent view closed? | Session fires `SessionStart`, `UserPromptSubmit`, `PermissionRequest` (also for AskUserQuestion), `PostToolUse`, `Stop`, `StopFailure` (`reason: model_not_found`), `SessionEnd` (on `claude stop`), `Notification` types `permission_prompt` (~6 s after block) and `idle_prompt` (60 s after done). ⚠ `agent_needs_input` / `agent_completed` **never fire from the session**: they are emitted by the agent-view TUI process (its own session id) only while it is open. | Tested (t1–t7), binary strings |
| 2 | Sessions + sandbox stay up with no client? | Sessions: yes — 7 bg sessions alive 10+ min with no attach (each ~280–440 MB RSS + ~67 MB pty host, done ones included). Sandbox: ⚠ daemon auto-stops a sandbox ~30 s after its last exec/run session ends (bg sessions inside don't count) unless started detached (`sbx run -d`). | Tested / research (CONFIRMED from daemon logs in sbx-releases issues) |
| 3 | Long-running `sbx exec` keeps sandbox awake? survives suspend? | Keeps it awake: yes (an exec counts as a session) → ⚠ the watcher itself pins every sandbox it watches. Suspend: undocumented; likely VM freezes/resumes with host, in-guest API streams may reset. | Research; suspend = host test |
| 4 | `sbx ls` machine-readable + cheap? | `--format json` / `--json`; fields ~ `name,id,agent,status,workspace`, status `running`/`stopped`. Talks only to host daemon, never starts a sandbox. ⚠ no client timeout — wrap in `timeout 5`. | Research (schema LIKELY) |
| 5 | Several long-running watchers at once? | No documented limit; LIKELY fine. | Host test |
| 6 | How hooks reach a new sandbox | Plugin can install on first connect: hooks added to a settings file are picked up by **already running** sessions on their next turn (no restart). `~/.claude` persists across sandbox stop. | Tested (project-level settings file; user level inferred) |
| 7 | KWin window `pid` == `konsole --separate` PID | Yes per source: `--separate`/`--nofork` never forks or hands off; Window has `pid`. Spawn `/usr/bin/konsole` directly (no flatpak/kstart wrappers). | Research (source) + host test |
| 8 | `activeWindow` raises over another app | Per source yes — scripts bypass focus-stealing prevention; recent reports of fullscreen windows not raising on 6.7.x. | Research + host test |
| 9 | Plasma version | Plasma 6 API: `workspace.activeWindow`, `workspace.windowList()`. Check with `plasmashell --version`. | Host test |

Also confirmed again: `claude agents --json --all` ≈ 0.15–0.19 s, ~0.18 s CPU; Ctrl+Z ends `claude attach`.

## Host results (`host-checks.log`, 2026-11-26, LNP14s)

Versions: sbx v0.50.0, Plasma/KWin 6.7.5, Konsole 26.08.1, Wayland; kdotool not installed.

| Check | Result |
|-------|--------|
| 1 `sbx ls --format json` | Works. Fields: `name`, `id`, `agent`, `status` (`running`/`stopped`), `last_used_at`, `workspaces[]`, `created_at`. No field for attached clients or detached mode. |
| 1b cost | 20 calls = 8.8 s wall, 4.7 s CPU → ~0.44 s wall / ~0.24 s CPU per call. Every 10 s ≈ 2.4 % of a core. |
| 2 exec + `claude agents --json --all` | 0.72 s. `navirec` lists 10 `done` sessions — with `--all`, finished sessions pile up until `claude rm`. |
| 3 three concurrent execs | All three ran and returned. |
| 4 exec keeps sandbox up | Inconclusive: `navirec` had another client (`last_used_at` moved during the 60 s no-exec window), so it stayed `running`. |
| 5 exec wakes a stopped sandbox | **Confirmed**: `tram` went `stopped` → `running` (sbx printed "sandbox tram — started"). |
| 6 KWin `pid` == `konsole --separate` PID | **Confirmed**: one window with the spawned PID; title `deck-test — Konsole`, so `-p tabtitle=` works. |
| 7 `activeWindow` raises over another app | **Confirmed** (manual re-test): with the browser focused, the one-shot KWin script brought `deck-test` to the front and keyboard input went to it without a click. Not tested over a fullscreen app. |
| 8 suspend/resume | Not run (manual). |

Consequences:
- Read `sbx ls` every 30 s, not 10 s. A watcher's exec ending already signals that its sandbox stopped;
  `sbx ls` is only needed to find newly started sandboxes.
- The slot timeout X is essential: one sandbox alone holds 10 `done` sessions, enough to fill a 2×5 deck.

## Required changes to the design

1. ⚠ **Drop `agent_needs_input` / `agent_completed`**; they're agent-view-only. Use `PermissionRequest`
   (fires ~0.5 s before the key should go "needs you") and `Notification` with any type as a backup.
2. ⚠ **Add `PostToolUse`** to the hook list. Nothing in the spec's list fires when a blocked session is
   answered (blocked → working); without it the key stays "needs you" until the next refresh.
   Tested: answer via attach → `PostToolUse(AskUserQuestion)` → watcher shows working 0.4 s later.
3. ⚠ **Read `claude agents --json --all`, not `--json`.** Without `--all`, stopped sessions disappear
   (so "stopped" is never shown and the key would free instantly). With `--all`, done/failed/stopped
   stay until `claude rm`; "removed from list" then means `claude rm`.
4. ⚠ **Decide the sandbox-lifetime policy.** The watcher's exec keeps a sandbox up forever; without it,
   a non-detached sandbox stops 30 s after the last attach and kills its bg sessions. Options:
   (a) accept it: bg sessions need a running sandbox anyway, so the watcher doubling as keep-alive is
   arguably the feature; stop the watcher when the sandbox has no live (working/blocked) session for X
   so the sandbox can idle out; (b) require `sbx run -d` and treat the watcher as passive.
   "Never wake a stopped sandbox" still holds only if exec is started right after `sbx ls` says
   `running` (`sbx exec` on a stopped sandbox starts it; there is no `--no-start`).

## Smaller adjustments

- Hooks fire a few ms **before** `claude agents` reflects the new state → debounce 0.4 s plus a
  follow-up read at +2 s (in `watcher/deck-watch`).
- Watcher emits a heartbeat line per refresh so the plugin can mark a sandbox offline when the exec
  hangs (spec's "only when it changes" can't distinguish quiet from dead).
- Agent view itself fires `SessionStart`/`SessionEnd` with its own session id; the watcher only uses
  hooks as nudges, so this is harmless.
- Hook nudge must never block a session: watcher holds the FIFO open read-write; hook uses `timeout 1`.
- Done sessions keep their processes (~350 MB each) until `claude rm`; consider whether the key
  timeout X should also offer cleanup (out of scope today).
- `~/.claude/sessions/<pid>.json` updates within ms of every status change — an undocumented
  alternative nudge source (inotify) if hooks ever prove unreliable. Not used, per the spec's rule.

## Measured

| What | Result |
|------|--------|
| Hook → watcher output (working / done / unblocked) | 0.56 s / 0.65 s / 0.43 s |
| `PermissionRequest` → `state: blocked` visible | ~0.4–1.5 s |
| `Stop` → `state: done` visible | ~0.04–0.3 s |
| `claude agents --json --all` CPU per call | ~0.24 s (5 calls = 1.2 s user+sys) |
| Watcher idle CPU (45 s refresh, no activity, 180 s window) | 2.42 s → ~1.3 % of one core (~0.05 % of the 24-core VM); all of it the periodic refresh, the blocked `read` costs nothing |

Idle cost is not "near zero" at a 45 s refresh. Hooks cover every transition tested, so raise the
safety refresh to 120–300 s (≈0.1–0.2 % of a core) and keep the heartbeat at that cadence.

## Files

- `watcher/deck-watch` — in-sandbox watcher (bash + jq), `watcher/deck-nudge` — hook command,
  `watcher/settings-hooks.json` — hook block to merge into `/home/agent/.claude/settings.json`
  (paths point at this checkout; adjust on install).
- `experiments/` — hook logger, state poller, pty attach driver used for the tests.
- `research/host-side.md` — sbx/KWin/Konsole research with sources.
- `host-checks.sh` — run on the laptop to settle the UNKNOWN host items.
