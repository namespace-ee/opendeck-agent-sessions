# Adding a terminal

A key press opens the session in a terminal window, brings that window to the front, retitles it as the
session's state changes, and on a long press replaces it. That is the job of a **UI adapter**
(`plugin/src/ui/`); the controller knows nothing else about terminals. Today:

| Adapter | Platform | Terminals | How |
|---|---|---|---|
| `plasma6.ts` | Linux, KDE Plasma 6 | Konsole | `konsole --separate`, KWin scripts and Konsole's D-Bus through `qdbus6` |
| `macos.ts` | macOS | Ghostty (1.3+), iTerm2, Terminal.app | AppleScript through `osascript` |

`plugin.ts` picks the adapter by platform (`DECK_UI=plasma6|macos` overrides). An adapter that offers several
terminals lists the installed ones in `terminalChoices()`; the settings panel then shows the **Open sessions in** dropdown and
the controller calls `setTerminal(id)` with the user's choice (`""` = automatic).

## What a UI adapter must do

The interface is `plugin/src/ui/ui.ts`. The parts that are easy to get wrong:

- **`open(title, argv)`** opens a *new* window running `argv` and returns a handle (`WindowRef`): a string the
  adapter can parse back, prefixed with something of its own (`konsole:…`, `ghostty:…`). Handles are saved in
  OpenDeck's settings and outlive the plugin, the terminal and a reboot, so a handle must never match some
  *other* window later (Konsole: PID plus process start time; Ghostty and iTerm2: their UUIDs).
- **`isOpen(ref)`** is synchronous: answer from what `refresh()` last saw. `refresh()` runs once per round
  (every few seconds) and must not start the terminal if it isn't running.
- **`close(ref)`** must not make the terminal ask "close the running process?". The macOS adapter stops the
  session's own process instead (`claude attach`, `codex resume` or `sbx exec`; the session itself keeps running)
  and lets the window close by itself.
- **`focus(ref)`** brings the window to the front, from another app and from another desktop or Space.
- **`setTitle(ref, title)`** should win over the title Claude Code sets itself (Konsole: tab title format; Ghostty:
  `set_surface_title`; iTerm2: the session name).
- **`setAttention(ref, on)`** flags the window without focusing it, where the platform allows (KWin does; macOS
  doesn't, so it does nothing there).

## Another macOS terminal with AppleScript

If the terminal has an AppleScript dictionary (look for an `.sdef` in its app bundle:
`ls /Applications/<App>.app/Contents/Resources/*.sdef`), it is a few entries in `plugin/src/ui/macos.ts`:

1. Add its id to `MAC_TERMINALS`, in the order Automatic should prefer it.
2. Add it to `APP`: bundle id (`osascript -e 'id of app "<App>"'`), the `.app` folder name and the name the
   dropdown shows.
3. Add its scripts to `SCRIPTS`. Each gets its values in `argv` (no quoting of your own):
   - `open`: `argv` item 1 is the path of a launcher script. Open a new window that runs it, bring the app to
     the front, and return the new window's key: anything `list` will return for that window and `focus` and
     `title` can find it by. Prefer a stable unique id (a UUID) over a window number.
   - `list`: the keys of every open window, one per line. Wrap it in `if application id "<bundle id>" is running`
     so that it never starts the app.
   - `focus`: `argv` item 1 is a key. Bring that window to the front; fail with `error` if there is none.
   - `title`: `argv` items 1 and 2 are the key and the title.
   - `close`, optional: only if the terminal keeps a window open after its process ends (Terminal.app does).
     It runs half a second after the process was stopped.
4. Teach the fake `dev/fake/osascript` to recognise the new scripts, if they don't contain any of the phrases it
   looks for (`new window`, `id of every`, `set_surface_title`, `focus terminal`, `close window`, …), and add the
   terminal to the tests in `plugin/test/macos.test.ts`.
5. Try each script by hand first: `osascript -e '<script>' <args>`. Watch out for objects referenced by
   position. iTerm2's `repeat with w in windows` refers to "window 1" and so on, and selecting a window reorders
   them, so its `focus` selects the window last.

The launcher is why `open` takes a plain path. It saves the PID that `close` stops (with its start time, so a
reused PID is never stopped), sets the plugin's PATH (a terminal started from the Dock has a bare one, without
`/opt/homebrew/bin`), starts the session in the home directory, and saves each terminal from shell-quoting the
command its own way (Terminal.app even types it into the
user's shell, which may be fish).

## A terminal without AppleScript

kitty (`kitty @`), WezTerm (`wezterm cli`) and others are controlled with a command-line tool instead. The macOS
adapter's per-terminal parts are AppleScript only, so such a terminal needs either a second kind of entry in
`macos.ts` (open, list, focus, title as commands rather than scripts) or an adapter of its own. An adapter of its
own also means `plugin.ts` choosing between adapters, and the settings dropdown, which today lists one
adapter's terminals, listing several.

## Another Linux desktop or terminal

Write an adapter next to `plasma6.ts` (for example for GNOME Terminal, or Konsole without KWin), implement
`UiAdapter`, and choose it in `plugin.ts`, for example by `XDG_CURRENT_DESKTOP` or `DECK_UI`. Focusing a window
from another process is the hard part on Wayland: Plasma allows it through a KWin script, while other
compositors may not allow it at all.

## Testing

- `cd plugin && npm test` runs everything, against fakes: no terminal opens. On macOS the Konsole tests are
  skipped.
- On a deck: `tools/install-plugin.sh`, then a short press, a second short press and a long press on a session's
  key. Read the log (`[Agent sessions]` lines in OpenDeck's log) for `window refresh failed` or `osascript failed`.
