# opendeck-agent-sessions

An OpenDeck plugin for KDE Plasma (Wayland): a block of keys shows the coding-agent sessions (today:
Claude Code background sessions) of every running Docker sandbox (`sbx`), one session per key, coloured
by state. A short press focuses the session's Konsole window or opens one attached to it; a long press
replaces that window.

Spec: the Claude Doc "opendeck-plasma-sbx-claude". Research and measurements behind it: `docs/`.

## Layout

| Path | What |
|---|---|
| `plugin/src/core/` | Pure logic, no I/O: slot assignment, watcher lifetime, parsers |
| `plugin/src/` | OpenAction protocol client, controller, key renderer, entry point |
| `plugin/src/adapters/` | `sbx` calls; Konsole windows and KWin focus |
| `watcher/` | In-sandbox scripts: `deck-watch.sh` (session snapshots), `install-hooks.sh` (nudge hooks) |
| `tools/` | For users: `install-plugin.sh`, `virtual-deck.sh` |
| `dev/` | For development: headless OpenDeck session, fakes for `sbx`/`claude`/`konsole`/`qdbus6` |
| `docs/` | Install guide, virtual deck, findings, research |

## Develop

```
cd plugin
npm ci
npm test          # builds dist/, then 44 tests: unit + end-to-end against a fake OpenDeck
npm run build     # dist/dev.opendeck-agent-sessions.sdPlugin
watcher/test/install-hooks.test.sh   # hook installer
watcher/test/e2e-local.sh            # watcher + hooks against one real local session
watcher/test/heartbeat.test.sh       # busy sandbox still sends heartbeats
```

Install: `docs/install.md`. No device: `docs/virtual-deck.md`.
