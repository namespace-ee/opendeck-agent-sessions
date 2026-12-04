# opendeck-agent-sessions

An OpenDeck plugin for KDE Plasma (Wayland) and macOS: a block of keys shows the coding-agent sessions (Claude Code
background sessions, Codex sessions) of every running Docker sandbox (`sbx`) and of this computer, one session per key,
coloured by state. A short press focuses the session's terminal window (Konsole; on macOS Ghostty, iTerm2 or
Terminal.app) or opens one attached to it; a long press replaces that window; held 3 s, the session leaves its key
(stopped if it runs, never removed).

Spec: `docs/spec.md` (goal, requirements, design, what is verified and open). Research and measurements behind it: `docs/`.

## Layout

Three kinds of adapter, each replaceable on its own: a **UI** shows a session's terminal, a **host** is where
sessions run, an **agent** runs them. The controller knows them only through their interfaces.

| Path | What |
|---|---|
| `plugin/src/plugin.ts` | Entry point and composition root: picks the UI, hosts and agents |
| `plugin/src/controller.ts` | Environments (one watcher each, plus channels), keys, slots, windows, settings |
| `plugin/src/core/` | Pure logic, no I/O: slot assignment, overview key settings, parsers (watcher lines, `sbx events`) |
| `plugin/src/ui/` | UI adapters: `plasma6.ts` (Konsole windows, KWin focus), `macos.ts` (Ghostty, iTerm2 or Terminal.app through `osascript`) |
| `plugin/src/hosts/` | Host adapters: `sbx.ts` (Docker sandboxes), `local.ts` (this computer) |
| `plugin/src/agents/` | Agent adapters: `claude.ts` (line agent: sessions through the watcher, `claude attach`), `codex.ts` (stream agent: `codex app-server proxy` channel, `codex resume`) |
| `plugin/src/sys/` | Process helpers shared by UI and host adapters |
| `plugin/src/opendeck.ts`, `render.ts` | OpenAction protocol client, key images |
| `watcher/` | The environment watcher, run by path in the environment through its host (from the plugin's own `watcher/` here; copied to `~/.local/share/opendeck-agent-sessions/watcher/` in a sandbox): `env.sh` (the loop: agent states, heartbeat, commands), and one fragment per agent, sourced by `env.sh`: `claude.sh` (sessions on file changes, through its notifier `claude-notify.cjs`), `codex.sh` (is the daemon up) |
| `tools/` | For users: `install-plugin.sh`, `virtual-deck.sh` |
| `dev/` | For development: headless OpenDeck session, fakes for `sbx`/`claude`/`codex` (+ `codex-daemon`)/`konsole`/`qdbus6`/`osascript`; `dev/real/konsole`, a Konsole stand-in that runs the real agents in a pty and records the screen |
| `docs/` | Spec (`spec.md`), install guide (Linux and macOS), adding a terminal (`terminals.md`), virtual deck, findings, research (`research/codex.md`: how the Codex daemon behaves), OpenAction catalogue entry and icon (`openaction/`) |

## Develop

```
cd plugin
npm ci
npm test          # builds dist/, then unit + end-to-end tests against a fake OpenDeck
npm run build     # dist/ee.namespace.agent-sessions.sdPlugin
npm run package   # dist/ee.namespace.agent-sessions.zip, the release asset
watcher/test/claude-notify.test.sh     # reads `claude agents` only on relevant file changes
watcher/test/claude-heartbeat.test.sh  # busy environment still sends heartbeats
watcher/test/claude-e2e-local.sh       # watcher against one real local session, start to removal
watcher/test/codex.test.sh             # Codex up/down: never starts the daemon, tells a dead socket, picks up a new one
DECK_REAL_AGENTS=1 DECK_REAL_FOLDER=<trusted dir> node --import tsx --test test/e2e-real-overview.test.ts
                                       # overview keys against the real, logged-in claude and codex (Linux)
```

Install: `docs/install.md`. No device: `docs/virtual-deck.md`.

## Release

OpenDeck's plugin store lists the plugin through the [OpenAction catalogue](https://github.com/OpenActionAPI/plugins)
and installs the `.zip` of this repo's latest GitHub release.

1. Bump `Version` in `plugin/manifest.json`.
2. `cd plugin && npm run package`.
3. Create a GitHub release `v<version>` with `plugin/dist/ee.namespace.agent-sessions.zip` attached.

The catalogue entry and its icon are in `docs/openaction/`. The entry's `name` and `author` must match the
manifest, and its `description` must match the repo's GitHub description, word for word.

## Notes

Things that cost time to find out. Record new ones here.

- **No key for a Claude session?** The deck shows background sessions only (`kind == "background"` in
  `claude agents --json --all`). An interactive session has no key until it is backgrounded with `<`.
  Check: `sbx exec <sandbox> claude agents --json --all | jq -c '.[] | {kind, state, name, id}'`.
- **No key for a Codex session?** The deck never starts the Codex daemon; `codex` does. Until then the log
  says `codex=down`. A socket left behind by a killed daemon (sandbox stopped) doesn't
  count: the watcher probes it. Check: `sbx exec <sandbox> codex app-server daemon version` (`"status":"running"`).
- **Who holds a sandbox awake:** `sbx inspect <sandbox> --json` → `sessions`, the daemon's own count of
  `sbx exec` clients; it matches `pgrep -af 'sbx (exec|run)'` on the laptop.
  Don't count processes inside the sandbox: exec'd processes can outlive their closed `sbx exec`.
- **macOS:** `/bin/bash` is 3.2: `read -t` takes whole seconds only (`-t 0` never reads) and `-nt` compares whole
  seconds; no `setpriv`, no `/proc`, no GNU `tar --transform`. The plugin and watcher avoid all of these; the
  Konsole tests (`/proc`, KWin) are skipped off Linux.
- **Overview key opens on Claude's trust question?** `claude agents` asks to trust its working directory
  unless it is trusted, and for `$HOME` on every start. Set the key's folder to a trusted project.
- **`codex agents` starts the Codex daemon** (no `--remote`), unlike the deck itself; once up, the watcher
  reports Codex up as usual. With `--remote unix://` it would only connect to a running one.
- **Overview key red?** Its agent's harness died without cleaning up while the watcher saw it. Claude:
  `daemon.status.json` names a dead `supervisorPid` (`claude daemon status`); Codex: the socket refuses
  (`codex app-server daemon version`). A press restarts it (`claude agents` / `codex agents` start it).
  Yellow: `claude auth status` / `codex login status` says not logged in.
- **`claude daemon stop` refuses** the usual on-demand supervisor ("transient"); `--any` stops it cleanly.
  Never test daemon stops or kills against your real `~/.claude` or `~/.codex`: they supervise live
  background sessions. Use a throwaway `HOME` / `CODEX_HOME`.
- **sbx timing:** a sandbox stops ~30 s after its last exec ends; idle execs are never timed out.
- **Behaviour that stops on its own** (the deck letting go of a sandbox, a channel giving up) is a design
  decision: state its rules in `docs/install.md` and agree on them before building or changing it. When
  logic is replaced, remove the old path entirely.
