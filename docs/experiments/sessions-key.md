# Experiment: the Sessions key

Status: design note, not built. Once it has been tried on a deck and kept, it moves into `spec.md` and this file
goes away.

## Problem

Keys show the sessions that are live now. A finished, failed, stopped or offline session frees its key after X
(30 minutes by default), and a session that is already finished when the plugin first sees it (after a reboot,
for example) never gets one. Claude Code keeps listing those sessions until `claude rm`, so after a weekend the
deck shows only what still runs, while work you meant to come back to is out of sight.

Setting X to Never (PR #13) keeps finished sessions on their keys, but it doesn't bring back the ones that were
already freed or never shown, and it doesn't help once there are more sessions than keys.

## Idea

A second action, **Agents → Sessions**, that you place on any key. It never holds a session itself: session keys
fill around it as today. It shows how many sessions there are and how many are out of sight, and a press puts the
hidden ones back on free keys.

## What the key shows

Design E3, "lit when there's work" (picked from eight variations drawn on a design canvas):

```
 something to place          nothing to place
┌──────────────┐            ┌──────────────┐
│ 14 sessions  │            │      14      │   grey on a dark key
│     +5       │  solid     │  deck full   │   (or "all on keys",
│ of 9 hidden  │  blue      │   9 hidden   │    or "no sessions")
└──────────────┘            └──────────────┘
```

- **Something to place:** a solid blue key with "+N" large: how many hidden sessions a press would place (the
  smaller of the hidden sessions and the free session keys). Above it the total, below it the hidden count.
  **Yellow** instead of blue while a blocked session is hidden.
- **Nothing to place:** a dark, quiet key in grey that says why: "all on keys", "deck full" with the hidden
  count, or "no sessions". A blocked session hidden on a full deck still gets a yellow border: a press can't
  help, but it needs you.
- **All sessions** are every session the plugin tracks, with a key or without: those listed by the agents it
  follows now, and remembered ones whose environment is offline (a stopped sandbox).

The image is drawn by the plugin like the session keys (144×144 SVG, `render.ts`) and redrawn whenever the
counts change. Secondary text is 18 px on the 144 px image, so it still reads on a 72 px key.

## What a press does

Short press: put the hidden sessions on free session keys, in this order:

1. blocked;
2. working;
3. everything else, newest first.

- **"Hidden"** means tracked but without a key: freed after X, never given one (finished at first sight), or
  waiting because the keys were full.
- **Recall everything**, however old. A session you keep for later is the point; if there are too many, that is
  the cue to `claude rm` some.
- **A recalled session that isn't live** starts X again from the press, so with X = 30 minutes it clears again
  after 30 minutes. With X = Never it stays.
- **Placement:** sessions fill free keys in the usual order (row by row), the way new sessions do.
- **Feedback:** after a press that placed sessions, the key shows a green check and "N placed" for 1.5 s,
  then its usual state. A press with nothing to place changes nothing.
- **No free keys:** nothing happens. Paging through more sessions than keys is for later.

Long press: nothing for now. It is kept free for paging.

## Limits

- **Stopped sandboxes:** sessions the plugin saw before their sandbox stopped are recalled as offline (grey);
  pressing one wakes the sandbox and attaches, as offline keys do today. A session the plugin never saw is
  unknown until its sandbox runs again, because the plugin never wakes a sandbox on its own.
- **Codex** keeps a finished thread only for X (the plugin can't ask for it later), so finished Codex sessions
  older than X can't be recalled. With X = Never they stay until the plugin restarts. Live Codex sessions keep
  their keys anyway.
- **Turned-off hosts:** their sessions are not counted and not recalled, as today.

## Open questions

- **"Newest" for finished sessions.** `claude agents` reports only `startedAt`. The plugin also records when it
  saw a session stop being live (`inactiveSince`), but for a session finished at first sight that is just when
  the plugin first saw it. Proposal: order by `inactiveSince`, then `startedAt`. Claude's per-session state files
  carry an `updatedAt` that the watcher's notifier already reads, if a true "last active" proves necessary.
- **Remembered sessions after a restart.** The saved slot entries carry no `startedAt`. Fine for ordering by
  `inactiveSince`; check that nothing else needs it.
- **Counting window:** should the big number count every session, or only those not yet removed by `claude rm`?
  (They are the same today; noted in case an agent keeps sessions differently.)

## What it touches

- **`manifest.json`:** a second action. OpenDeck reads an action's definition only when the key is placed, so
  users drag the new key on once; Agent session keys are unaffected.
- **`plugin.ts`:** route the new action's events.
- **`controller.ts`:** the hidden list and counts, and the recall itself.
- **`core/slots.ts`:** recall as a pure function next to `assign`: which hidden sessions go to which free keys.
- **`render.ts`:** the Sessions key's image.
- **Tests:** recall order, X restarting at the press, nothing placed without free keys, offline sessions, the
  counts, and an e2e press.

## Trying it

Build it on a branch, use it on a deck for a while (Monday mornings especially), then decide: keep it and move
this into `spec.md`, change it, or drop it.
