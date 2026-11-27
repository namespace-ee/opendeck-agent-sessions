# opendeck-agent-sessions

An OpenDeck plugin for KDE Plasma (Wayland): a block of keys shows the coding-agent sessions (Claude Code
background sessions, Codex sessions) of every running Docker sandbox (`sbx`), one session per key,
coloured by state. A short press focuses the session's Konsole window or opens one attached to it; a
long press replaces that window.

Spec: `docs/spec.md` (goal, requirements, design, what is verified and open). Research and measurements behind it: `docs/`.

## Layout

Three kinds of adapter, each replaceable on its own: a **UI** shows a session's terminal, a **host** is where
sessions run, an **agent** runs them. The controller knows them only through their interfaces.

| Path | What |
|---|---|
| `plugin/src/plugin.ts` | Entry point and composition root: picks the UI, hosts and agents |
| `plugin/src/controller.ts` | Environments, feeds, keys, slots, windows, settings |
| `plugin/src/core/` | Pure logic, no I/O: slot assignment, feed lifetime, parsers |
| `plugin/src/ui/` | UI adapters: `plasma6.ts` (Konsole windows, KWin focus) |
| `plugin/src/hosts/` | Host adapters: `sbx.ts` (Docker sandboxes) |
| `plugin/src/agents/` | Agent adapters: `claude.ts` (file-notified watcher, `claude attach`), `codex.ts` (waits for the Codex daemon, then its app-server proxy; `codex resume`) |
| `plugin/src/sys/` | Process helpers shared by UI and host adapters |
| `plugin/src/opendeck.ts`, `render.ts` | OpenAction protocol client, key images |
| `watcher/` | Scripts the feeds run in the sandbox: `deck-watch.sh` (Claude: session snapshots on file changes), `install-hooks.sh` (Claude: removes hooks earlier versions installed), `codex-proxy.sh` (Codex: waits for the daemon, then becomes its proxy) |
| `tools/` | For users: `install-plugin.sh`, `virtual-deck.sh` |
| `dev/` | For development: headless OpenDeck session, fakes for `sbx`/`claude`/`codex` (+ `codex-daemon`)/`konsole`/`qdbus6` |
| `docs/` | Spec (`spec.md`), install guide, virtual deck, findings, research (`research/codex.md`: how the Codex daemon behaves) |

## Develop

```
cd plugin
npm ci
npm test          # builds dist/, then unit + end-to-end tests against a fake OpenDeck
npm run build     # dist/dev.opendeck-agent-sessions.sdPlugin
watcher/test/install-hooks.test.sh   # hook installer/remover
watcher/test/notify.test.sh          # reads `claude agents` only on relevant file changes
watcher/test/e2e-local.sh            # watcher against one real local session, start to removal
watcher/test/heartbeat.test.sh       # busy sandbox still sends heartbeats
watcher/test/codex-proxy.test.sh     # Codex feed waits for the daemon, never starts it, handles a dead socket
```

Install: `docs/install.md`. No device: `docs/virtual-deck.md`.

## Notes

Things that cost time to find out. Record new ones here.

- **No key for a Claude session?** The deck shows background sessions only (`kind == "background"` in
  `claude agents --json --all`). An interactive session has no key until it is backgrounded with `<`.
  Check: `sbx exec <sandbox> claude agents --json --all | jq -c '.[] | {kind, state, name, id}'`.
- **No key for a Codex session?** The deck never starts the Codex daemon; `codex` does. Until then the log
  says `waiting for the Codex daemon`. A socket left behind by a killed daemon (sandbox stopped) doesn't
  count: the feed probes it. Check: `sbx exec <sandbox> codex app-server daemon version` (`"status":"running"`).
- **Who holds a sandbox awake:** `sbx inspect <sandbox> --json` → `sessions`, the daemon's own count of
  `sbx exec` clients (the deck's feeds included); it matches `pgrep -af 'sbx (exec|run)'` on the laptop.
  Don't count processes inside the sandbox: exec'd processes can outlive their closed `sbx exec`.
- **sbx timing:** a sandbox stops ~30 s after its last exec ends; idle execs are never timed out;
  `last_used_at` moves only when a new exec starts, never while an attach window stays open.
- **Behaviour that stops on its own** (the deck letting go of a sandbox, a feed giving up) is a design
  decision: state its rules in `docs/install.md` and agree on them before building or changing it. When
  logic is replaced, remove the old path entirely.
