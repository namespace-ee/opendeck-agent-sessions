Feedback round 2 for the spec "opendeck-plasma-sbx-claude" (from building and running v0.1, 2026-11-26).
Facts found while building; none changes the design. Suggested placement in brackets.

1. Watcher must end with the plugin [Solution → Watcher]
   A killed or reloaded plugin left its `sbx exec` watcher running; with real sbx that keeps the sandbox
   awake forever and they accumulate per OpenDeck restart. Fix in place: the watcher exits when its stdin
   (the plugin's pipe through `sbx exec -i`) reaches EOF. This is the reason for `-i`; worth saying so.

2. Hook FIFO path [Solution → Hooks]
   Hooks run in sessions started by the Claude daemon, whose environment differs from the exec's
   (e.g. XDG_RUNTIME_DIR), so the FIFO is a fixed path: `/tmp/deck-watch-<uid>.fifo`.

3. Hooks installed inline [Solution → Install]
   The hook is one shell line in settings.json (marker `DECK_HOOK`), no file in the sandbox. Install is
   idempotent, keeps other hooks, writes `settings.json.deck-backup`, and has uninstall/status.

4. OpenDeck facts [Verified]
   - No virtual-device setting, but `opendeck --process-message '{"event":"registerDevice",…}'` creates
     one (any rows/columns); keyDown/keyUp the same way give real short and long presses. Forgotten on
     every OpenDeck restart; placed actions persist in the profile.
   - `opendeck --process-message` when OpenDeck is NOT running starts OpenDeck instead of sending.
   - A plugin symlinked into the plugins folder runs but its icons don't load; install by copying.
   - Plugins: `.js` CodePath runs with the system node (>= 20); `opendeck --reload-plugin <uuid>` reloads.

5. Key label for state blocked [Requirements 5; Solution → key table] — decided by the user
   Show the raw state: "blocked", not "needs you". Keys now show `state` from
   `claude agents --json --all` as-is (working, blocked, done, failed, stopped) plus offline.
   Note: Claude's agent view groups finished sessions as "completed"; the JSON state stays "done".

6. Sessions already finished at first sight get no key [Slots and ordering] — decided by the user
   `claude agents --json` has no finish time, so X can't be applied to a session first seen as
   done/failed/stopped (plugin start, new sandbox). Such a session gets no key; it gets one only if it
   becomes working/blocked again. A session seen live keeps its key for X after it finishes. Keys freed by
   the timeout stay free across plugin restarts.

7. Window title and taskbar attention [Key press and windows] — decided by the user, verified on Plasma 6.7.5
   - Title "<sandbox> • <session name> • <state>" (Konsole appends " — Konsole"): set at launch with
     `konsole --separate -p tabtitle=…`, then on every state/name change through the window's own D-Bus
     name `org.kde.konsole-<pid>` /Sessions/1: setTabTitleFormat(0, t) + setTitle(1, t). Instant and stable.
     "%" is dropped from names (Konsole title format placeholders).
   - While the session is blocked, the window's taskbar entry asks for attention without taking focus:
     one-shot KWin script `w.demandsAttention = true`, cleared (false) when it is no longer blocked.

8. Two-key swap [Slots and ordering; Key press and windows] — decided by the user
   Holding two Claude session keys together for the long-press time swaps their sessions (or moves a
   session onto an empty key). A deliberate exception to "a shown session never moves"; the new places
   are sticky. The second key must go down before the first's long press fires; both single actions are
   cancelled; released early or a third key: nothing. Overlapping presses through OpenDeck not yet
   verified on hardware or the virtual deck.

9. Defaults the spec leaves open (awaiting the user's confirmation)
   Plugin ID `dev.opendeck-plasma-sbx-claude`; long press fires at 600 ms while held; X and other
   values have no settings screen yet (edited in OpenDeck's settings file for the plugin).
