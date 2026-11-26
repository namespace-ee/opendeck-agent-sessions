# How the Codex daemon behaves (2026-11-26)

Measured against Codex CLI 0.172.0 (ChatGPT login) inside sandbox `deck`, and through `sbx` v0.50.0 from
the laptop. Scripts: `docs/experiments/codex/` (`rpc.mjs` = JSON-RPC client over the proxy, `pty.py`
drives the TUI in a pty, `codex-host-checks.sh` = the host run, `event-traces.jsonl` = condensed events).
The agent adapter (`plugin/src/agents/codex.ts`, `plugin/src/core/codex.ts`) is built on these facts.

## The daemon

Since 0.157, every interactive Codex session runs in a shared **app-server daemon** in the user's home
(`daemon_auto_start`, on by default). Its control socket is
`~/.codex/app-server-control/app-server-control.sock`.

| # | Question | Answer |
|---|---|---|
| 1 | Do sessions keep running with no client? | **Yes.** An API-started turn finished 58 s after its client left. A TUI hung up (SIGHUP, as when Konsole closes) 14 s into a turn: the turn still completed with its full output. |
| 2 | How do you start a "background" session? | Just run `codex`, then close the terminal, or press Ctrl+C → *Run in background*. |
| 3 | Listing live sessions | `thread/loaded/list` returns the ids loaded in memory. `thread/read` and `thread/list` items carry `status`. The local server **rejects** the `originators` filter of `thread/list` ("hosted backends only"), so filter on the client side. |
| 4 | Change signal | `thread/started`, `thread/status/changed` and `thread/closed` are **broadcast to every connected client**, including one that never touched the thread. No hooks or polling are needed. Approval *requests* go only to clients subscribed to the thread, so a passive watcher never has to answer one. |
| 5 | Blocked | `{type:"active", activeFlags:["waitingOnApproval"]}` (or `waitingOnUserInput`). It stays that way after the requesting client leaves. |
| 6 | Attach | `codex resume <id> --remote unix://` works on loaded and unloaded threads. It reloads the thread (`notLoaded` → `idle`, with **no** `thread/started`), shows the history, and re-delivers a pending approval. Through `sbx exec -it` in a real Konsole window: attaches, renders, and closing the window keeps the turn running. |
| 7 | Does an attached client keep the thread loaded? | Yes: 75 s of idle attach, still loaded. |
| 8 | Unload | An idle thread with no subscriber is unloaded **60 s** after its last client left (`notLoaded`, then `thread/closed`). Seen four times, always 60 s. |
| 9 | Detach keys | Closing the window is safe. Ctrl+C during a turn opens *Cancel task* (highlighted) / *Run in background*: Ctrl+C then Enter cancels. |
| 10 | Transport | The control socket speaks **WebSocket** (HTTP upgrade, then one JSON-RPC message per text frame). `codex app-server proxy` relays its raw bytes over stdio, so the client does the upgrade and the framing. Plain JSON lines get no answer. Upgrade plus `initialize` takes about 250 ms. |
| 11 | Daemon down | `proxy` exits 1 at once. `codex app-server daemon start` takes about 0.35 s and is idempotent (`alreadyRunning`). |
| 12 | Cost | Daemon about 115 MB RSS idle, plus a self-update process (`pid-update-loop`) of about 61 MB. Proxy about 21 MB. Finished threads are unloaded, so they don't accumulate memory. |
| 13 | Through `sbx exec` from the host | Upgrade `101`. Connect, `initialize` and two calls take about 1.05 s end to end. |
| 14 | Orphans | SIGKILL of the host-side `sbx exec` makes the in-sandbox proxy exit. |
| 15 | Failure | An unknown model gives `systemError`, an `error` notification, and `turn/completed` with `status:"failed"` (`codexErrorInfo:"modelNotFound"`). |
| 16 | `sbx` | Codex is a built-in `sbx` agent, but sandboxes made with `sbx create shell` report `agent: shell` whatever is installed, so the plugin detects installed CLIs instead. |

## Thread fields used

- `id`: UUIDv7. Used as the slot key and for `resume`. Ids created close together share their first 8
  characters.
- `sessionId`: shared by a whole tree of subagent threads, so it is not a key.
- `parentThreadId`: set on subagents (no key).
- `ephemeral`: no key.
- `name`: an auto-generated title. When it is missing, the first line of `preview` (the first prompt)
  is used.
- `createdAt`, `updatedAt`: **seconds**.
- `originator`: `"codex-tui"` for TUI sessions (and for clients that use the TUI's user agent).
  `source` is not reliable: it said `"vscode"` for a TUI thread.

## State mapping

| Codex | Key |
|---|---|
| `active`, no flags | working |
| `active` + `waitingOnApproval` / `waitingOnUserInput` | blocked |
| `idle` | done; failed if the last `turn/completed` had `status:"failed"` |
| `systemError` | failed |
| unloaded while `active` (daemon went away) | stopped |
| unloaded while idle | kept as done/failed for X, then gone |
| `thread/archived`, `thread/deleted` | gone at once |

## Open

- The daemon updates itself (`pid-update-loop`, `in_app_updates` on). `codex app-server daemon update`
  warns that it "may interrupt running work". Not yet checked: whether turning `in_app_updates` off
  stops the update loop.
- [openai/codex#48195](https://github.com/openai/codex/issues/48195): the daemon keeps the environment of
  whichever session started it. Inside a sandbox, all execs share one environment, so this is probably
  harmless. Not checked.
- The app-server protocol is marked experimental. The adapter sends `experimentalApi: true` and logs the
  server's user agent at connect.
