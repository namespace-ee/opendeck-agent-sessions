# opendeck-agent-sessions

An OpenDeck plugin for KDE Plasma (Wayland): a block of keys shows the coding-agent sessions (Claude Code
background sessions, Codex sessions) of every running Docker sandbox (`sbx`) and of this computer, one session per key,
coloured by state. A short press focuses the session's Konsole window or opens one attached to it; a
long press replaces that window.

Spec: `docs/spec.md` (goal, requirements, design, what is verified and open). Research and measurements behind it: `docs/`.

## Layout

Three kinds of adapter, each replaceable on its own: a **UI** shows a session's terminal, a **host** is where
sessions run, an **agent** runs them. The controller knows them only through their interfaces.

| Path | What |
|---|---|
| `plugin/src/plugin.ts` | Entry point and composition root: picks the UI, hosts and agents |
| `plugin/src/controller.ts` | Environments (one watcher each, plus channels), keys, slots, windows, settings |
| `plugin/src/core/` | Pure logic, no I/O: slot assignment, environment lifetime, parsers |
| `plugin/src/ui/` | UI adapters: `plasma6.ts` (Konsole windows, KWin focus) |
| `plugin/src/hosts/` | Host adapters: `sbx.ts` (Docker sandboxes), `local.ts` (this computer) |
| `plugin/src/agents/` | Agent adapters: `claude.ts` (line agent: sessions through the watcher, `claude attach`), `codex.ts` (stream agent: `codex app-server proxy` channel, `codex resume`) |
| `plugin/src/sys/` | Process helpers shared by UI and host adapters |
| `plugin/src/opendeck.ts`, `render.ts` | OpenAction protocol client, key images |
| `watcher/` | The environment watcher, run by path in the environment through its host (from the plugin's own `watcher/` here; copied to `~/.local/share/opendeck-agent-sessions/watcher/` in a sandbox): `env.sh` (the loop: agent states, heartbeat, commands), and one fragment per agent, sourced by `env.sh`: `claude.sh` (sessions on file changes, through its notifier `claude-notify.cjs`), `codex.sh` (is the daemon up) |
| `tools/` | For users: `install-plugin.sh`, `virtual-deck.sh` |
| `dev/` | For development: headless OpenDeck session, fakes for `sbx`/`claude`/`codex` (+ `codex-daemon`)/`konsole`/`qdbus6` |
| `docs/` | Spec (`spec.md`), install guide, virtual deck, findings, research (`research/codex.md`: how the Codex daemon behaves) |

## Develop

```
cd plugin
npm ci
npm test          # builds dist/, then unit + end-to-end tests against a fake OpenDeck
npm run build     # dist/dev.opendeck-agent-sessions.sdPlugin
watcher/test/claude-notify.test.sh     # reads `claude agents` only on relevant file changes
watcher/test/claude-heartbeat.test.sh  # busy environment still sends heartbeats
watcher/test/claude-e2e-local.sh       # watcher against one real local session, start to removal
watcher/test/codex.test.sh             # Codex up/down: never starts the daemon, tells a dead socket, picks up a new one
```

Install: `docs/install.md`. No device: `docs/virtual-deck.md`.

## Notes

Things that cost time to find out. Record new ones here.

- **No key for a Claude session?** The deck shows background sessions only (`kind == "background"` in
  `claude agents --json --all`). An interactive session has no key until it is backgrounded with `<`.
  Check: `sbx exec <sandbox> claude agents --json --all | jq -c '.[] | {kind, state, name, id}'`.
- **No key for a Codex session?** The deck never starts the Codex daemon; `codex` does. Until then the log
  says `codex=down`. A socket left behind by a killed daemon (sandbox stopped) doesn't
  count: the watcher probes it. Check: `sbx exec <sandbox> codex app-server daemon version` (`"status":"running"`).
- **Who holds a sandbox awake:** `sbx inspect <sandbox> --json` → `sessions`, the daemon's own count of
  `sbx exec` clients (the deck's watcher and Codex proxy included); it matches `pgrep -af 'sbx (exec|run)'` on the laptop.
  Don't count processes inside the sandbox: exec'd processes can outlive their closed `sbx exec`.
- **`claude daemon stop` leaves attach windows dead.** A `claude attach` connected when the daemon stops
  neither exits nor reconnects (typing restarts the daemon but resumes nothing), so its Konsole window
  stays open on a hung client. A fresh `claude attach <id>` resumes the stopped session; that is why a
  short press on a stopped key replaces its window instead of focusing it.
- **sbx timing:** a sandbox stops ~30 s after its last exec ends; idle execs are never timed out;
  `last_used_at` moves only when a new exec starts, never while an attach window stays open.
- **Behaviour that stops on its own** (the deck letting go of a sandbox, a channel giving up) is a design
  decision: state its rules in `docs/install.md` and agree on them before building or changing it. When
  logic is replaced, remove the old path entirely.
