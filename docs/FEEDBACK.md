Feedback on the spec "opendeck-sbx-claude-code" — please revise the doc.

The design holds: a watcher in each sandbox, hooks only as nudges, sticky slots, and focus by PID through KWin. I tested it live in sandbox `deck` (Claude Code 2.1.332) and on the laptop (sbx v0.50.0, Plasma/KWin 6.7.5, Konsole 26.08.1, Wayland). Make these changes.

0. Rename
- Rename the project and doc title to `opendeck-plasma-sbx-claude`.

1. Hooks (Solution → Hooks bullet)
- Remove `Notification (agent_needs_input, agent_completed)`. Only the agent view TUI (`claude agents`) fires them, under its own session id, and only while it is open. A background session never fires them.
- What a background session does fire, all tested:
  - `SessionStart` and `UserPromptSubmit`.
  - `PermissionRequest`, which also fires for AskUserQuestion.
  - `Notification`: `permission_prompt` about 6 s after a block, and `idle_prompt` 60 s after it finishes.
  - `Stop`.
  - `StopFailure`, e.g. `reason: model_not_found`.
  - `SessionEnd`, on `claude stop`.
- Add `PostToolUse`. Nothing in the current list fires when a blocked session is answered (blocked → working). Without it, the key shows "needs you" until the next refresh. With it, the key changes 0.4 s after the answer.
- Hooks fire a few ms before `claude agents` shows the new state. The watcher should wait about 0.4 s after a nudge, then read again 2 s later.
- Hooks added to settings reach sessions that are already running, on their next turn. So "installed by the plugin on first connect" works and needs no restart. Tested with a project-level settings file; user level is inferred.

2. State source
- Use `claude agents --json --all` everywhere, not plain `--json`. Plain `--json` drops `stopped` sessions, so "stopped" would never show.
- With `--all`, done, failed and stopped sessions stay listed until `claude rm`. Change "a session removed from `claude agents --json` frees its key at once" to "a session removed with `claude rm`".
- Each call costs about 0.24 s of CPU. A 45 s safety refresh comes to about 1.3 % of one core while idle, which is not "near-zero". Set the refresh to 120–300 s and rely on hooks.
- `blocked` also showed for a session that was just idle after a reply that waited on the user, with no prompt or question open (seen once). So "Needs you" can mean "waiting for your reply", which only `Stop` signals.

3. Sandbox lifetime (new section, needs a decision)
- `sbx exec` on a stopped sandbox starts it; there is no `--no-start`. Confirmed: `tram` went stopped → running. "Never wake a stopped sandbox" holds only if the watcher execs right after `sbx ls` reports `running`.
- Research says the daemon stops a sandbox about 30 s after its last exec/run session ends. Background sessions inside don't count. An open exec does count, so the long-lived watcher keeps every watched sandbox up forever. Not yet confirmed on the laptop: the test sandbox had another client.
- Choose one:
  - (a) The watcher is also the keep-alive. Stop it once a sandbox has no working or blocked session for X, so the sandbox can idle out.
  - (b) Require `sbx run -d` and keep the watcher passive.
- **Decided (2026-11-27):** (a), but only when the deck's feeds are all that holds the sandbox. `sbx inspect
  <sandbox> --json` gives `sessions`, the daemon's own count of the execs holding it (checked against the
  `sbx exec` processes on the laptop). The rules are in `plugin/src/core/lifetime.ts` and `docs/install.md`
  ("Sandbox lifetime"). The first version stopped after X regardless and re-armed only when
  `last_used_at` moved, which an open attach window never does: keys stayed black while you worked.

4. Discovery
- `sbx ls --format json` fields: `name`, `id`, `agent`, `status` (`running`/`stopped`), `last_used_at`, `workspaces[]`, `created_at`. There is no attached or detached field.
- It costs about 0.44 s wall and 0.24 s CPU per call, about 2.4 % of a core at 10 s. Read it every 30 s instead.
  - A watcher's exec ending already signals that its sandbox stopped.
  - `sbx ls` is only needed to find new sandboxes.
- The CLI has no client-side timeout. Wrap every call as `timeout --foreground -k 2 5 sbx …`. Plain `timeout` moves sbx out of the terminal's foreground process group, which hung it and blocked Ctrl+C in testing.

5. Watcher
- Emit a heartbeat line on every refresh. With "prints only when it changes", the plugin can't tell a quiet watcher from a hung exec.
- Hold the nudge FIFO open read-write inside the watcher, and have hooks write with `timeout 1`, so a hook never blocks a session.
- Agent view also fires `SessionStart` and `SessionEnd` with its own id. That's harmless, since hooks are only nudges.
- A working prototype is in `deck/opendeck-sbx-claude-code/watcher/` (`deck-watch`, `deck-nudge`, `settings-hooks.json`).

6. Slots
- The timeout X is essential. `navirec` alone lists 10 `done` sessions, enough to fill a 2×5 deck.
- Every session, including done ones, keeps about 350 MB of processes until `claude rm`. Note it; cleanup stays out of scope.

7. Move to "Verified"
- Sessions stay up with no client: 7 sessions, 10+ minutes, nothing attached.
- Several long-running `sbx exec` at once: 3 concurrent, all fine.
- KWin window `pid` equals the `konsole --separate` PID, and `-p tabtitle=` sets the title.
- On Plasma 6.7.5, a one-shot KWin script (loadScript, run, unloadScript) setting `workspace.activeWindow` raises the window over a focused browser and gives it keyboard focus. Plasma 6 API: `activeWindow`, `windowList()`.
- `sbx ls` has JSON output and never starts a sandbox.
- `claude agents --json --all` takes 0.72 s from the host through `sbx exec`.
- Ctrl+Z ends `claude attach` and closes the window.
- Plasma version: 6.7.5.

8. Leave in "Open"
- Whether a sandbox auto-stops 30 s after its last exec; test on a sandbox with nothing attached.
- Suspend/resume: does the exec stream resume, and does a working session survive or fail?
- Focus over a fullscreen app; there are reports of it not working on Plasma 6.7.
- Whether hooks in user-level settings hot-reload; tested only at project level.

Evidence: `deck/opendeck-sbx-claude-code/FINDINGS.md`, `host-checks.log`, `research/host-side.md` (sources), `experiments/hook-events.jsonl`.
