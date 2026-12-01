import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, orderSlots, overview, recall, swapSlots, type SlotMap } from "../src/core/slots.ts";
import { renderOverview, renderPlaced } from "../src/render.ts";
import { originKey, type Session, type SessionState } from "../src/core/types.ts";

const MIN = 60_000;
const X = 30 * MIN;
let seq = 0;
const s = (env: string, startedAt: number, state: SessionState = "working"): Session => {
	const sessionId = `${env}-${startedAt}-${++seq}`;
	return { host: "sbx", env, agent: "claude", id: sessionId.slice(0, 8), sessionId, name: sessionId, startedAt, state };
};
const run = (prev: SlotMap, sessions: Session[], now = 0, slotCount = 4, online = new Set(sessions.map(originKey))) =>
	assign({ prev, sessions, online, slotCount, now, timeoutMs: X });
const on = (env: string) => originKey({ host: "sbx", env, agent: "claude" });
const slotOf = (m: SlotMap, x: Session) => m[x.sessionId]?.slot;

test("swapSlots exchanges two keys' sessions; an empty key takes the other's session; result stays sticky", () => {
	const a1 = s("a", 1), a2 = s("a", 2);
	const r1 = run({}, [a1, a2]);
	const sw = swapSlots(r1.slots, 0, 1);
	assert.deepEqual([slotOf(sw, a1), slotOf(sw, a2)], [1, 0]);
	const moved = swapSlots(sw, 0, 3); // key 3 is empty
	assert.deepEqual([slotOf(moved, a1), slotOf(moved, a2)], [1, 3]);
	const r2 = run(moved, [a1, a2], 1);
	assert.deepEqual([slotOf(r2.slots, a1), slotOf(r2.slots, a2)], [1, 3], "assign keeps the swapped places");
});

test("orderSlots reads row by row", () => {
	const keys = [
		{ context: "c", row: 1, column: 0 },
		{ context: "b", row: 0, column: 2 },
		{ context: "a", row: 0, column: 0 },
	];
	assert.deepEqual(orderSlots(keys).map((k) => k.context), ["a", "b", "c"]);
});

test("new sessions sort by sandbox name, then startedAt", () => {
	const b1 = s("b", 1), a2 = s("a", 2), a1 = s("a", 1);
	const { slots } = run({}, [b1, a2, a1]);
	assert.deepEqual([slotOf(slots, a1), slotOf(slots, a2), slotOf(slots, b1)], [0, 1, 2]);
});

test("slots are sticky: a later session of an earlier sandbox lands after, nothing moves", () => {
	const b1 = s("b", 1);
	const r1 = run({}, [b1]);
	const a9 = s("a", 9);
	const r2 = run(r1.slots, [b1, a9], 1);
	assert.equal(slotOf(r2.slots, b1), 0);
	assert.equal(slotOf(r2.slots, a9), 1);
});

test("claude rm (gone from list, sandbox online) frees the key at once", () => {
	const a1 = s("a", 1), a2 = s("a", 2);
	const r1 = run({}, [a1, a2]);
	const r2 = run(r1.slots, [a2], 1);
	assert.equal(r2.slots[a1.sessionId], undefined);
	assert.equal(slotOf(r2.slots, a2), 1);
});

test("done session keeps its key until X, then releases and does not come back", () => {
	const a1 = s("a", 1, "working");
	const r1 = run({}, [a1], 0);
	const done = { ...a1, state: "done" as const };
	const r2 = run(r1.slots, [done], 10 * MIN);
	assert.equal(slotOf(r2.slots, a1), 0);
	assert.equal(r2.slots[a1.sessionId].inactiveSince, 10 * MIN);
	const r3 = run(r2.slots, [done], 10 * MIN + X - 1);
	assert.equal(slotOf(r3.slots, a1), 0, "still within X");
	const r4 = run(r3.slots, [done], 10 * MIN + X);
	assert.equal(slotOf(r4.slots, a1), null, "released at X");
	const r5 = run(r4.slots, [done], 10 * MIN + X + 1);
	assert.equal(slotOf(r5.slots, a1), null, "stays released, not re-added as new");
});

test("first sight: a session already done/failed/stopped gets no key, until it is live again", () => {
	const done = s("a", 1, "done"), failed = s("a", 2, "failed"), stopped = s("a", 3, "stopped"), w = s("a", 4, "working");
	const r1 = run({}, [done, failed, stopped, w], 0);
	assert.deepEqual([done, failed, stopped].map((x) => slotOf(r1.slots, x)), [null, null, null]);
	assert.equal(slotOf(r1.slots, w), 0, "the live one takes the first key");
	assert.deepEqual(r1.waiting, [], "finished ones don't count as waiting");
	const r2 = run(r1.slots, [done, failed, stopped, w], 10 * X);
	assert.equal(slotOf(r2.slots, done), null, "still no key later");
	const r3 = run(r2.slots, [{ ...done, state: "working" }, failed, stopped, w], 10 * X + 1);
	assert.equal(slotOf(r3.slots, done), 1, "got a key once working again");
});

test("a released session stays released across its sandbox going offline and back (plugin restart)", () => {
	const a1 = s("a", 1, "done");
	const r1 = run({}, [a1], 0);
	const r2 = run(r1.slots, [a1], X); // released at X
	assert.equal(slotOf(r2.slots, a1), null);
	const r3 = run(r2.slots, [], X + 1, 4, new Set()); // restart: no watcher has reported yet
	const r4 = run(r3.slots, [a1], X + 2); // watcher reports, session still done
	assert.equal(slotOf(r4.slots, a1), null, "must not come back as new");
});

test("released session that becomes live again gets a key", () => {
	const a1 = s("a", 1, "done");
	const r1 = run({}, [a1], 0);
	const r2 = run(r1.slots, [a1], X);
	assert.equal(slotOf(r2.slots, a1), null);
	const r3 = run(r2.slots, [{ ...a1, state: "blocked" }], X + 1);
	assert.equal(slotOf(r3.slots, a1), 0);
});

test("working and blocked never time out", () => {
	const a1 = s("a", 1, "blocked");
	const r1 = run({}, [a1], 0);
	const r2 = run(r1.slots, [a1], 10 * X);
	assert.equal(slotOf(r2.slots, a1), 0);
});

test("offline sandbox: keys stay, show offline, time out after X", () => {
	const a1 = s("a", 1, "working"), b1 = s("b", 1, "working");
	const r1 = run({}, [a1, b1], 0);
	const r2 = run(r1.slots, [b1], 5, 4, new Set([on("b")])); // a's watcher gone
	assert.equal(r2.slots[a1.sessionId].state, "offline");
	assert.equal(slotOf(r2.slots, a1), 0);
	const r3 = run(r2.slots, [b1], 5 + X, 4, new Set([on("b")]));
	assert.equal(slotOf(r3.slots, a1), null, "released while offline: key freed, entry kept");
	assert.equal(slotOf(r3.slots, b1), 1);
});

test("sandbox back online restores state on the same key", () => {
	const a1 = s("a", 1, "working");
	const r1 = run({}, [a1], 0);
	const r2 = run(r1.slots, [], 5, 4, new Set());
	const r3 = run(r2.slots, [a1], 10);
	assert.equal(slotOf(r3.slots, a1), 0);
	assert.equal(r3.slots[a1.sessionId].state, "working");
	assert.equal(r3.slots[a1.sessionId].inactiveSince, null);
});

test("overflow: a blocked session takes a scarce key first, the rest follow sort order; live losers wait", () => {
	const d = s("a", 1, "working"), w = s("a", 2, "working"), b = s("b", 1, "blocked");
	const r = run({}, [d, w, b], 0, 2);
	assert.equal(slotOf(r.slots, d), 0, "sort order among non-blocked: a/1 before a/2");
	assert.equal(slotOf(r.slots, w), null);
	assert.equal(slotOf(r.slots, b), 1);
	assert.deepEqual(r.waiting.map((x) => x.sessionId), [w.sessionId]);
	// the waiting working session takes the next key that frees up
	const r1 = run(r.slots, [w, b], 1, 2, new Set([on("a"), on("b")])); // d removed (claude rm)
	assert.equal(slotOf(r1.slots, w), 0);
	const w2 = s("c", 1, "working");
	const r2 = run(r.slots, [d, w, b, w2], 1, 2);
	assert.deepEqual(r2.waiting.map((x) => x.sessionId).sort(), [w.sessionId, w2.sessionId].sort());
	assert.equal(slotOf(r2.slots, w2), null);
});

test("waiting session takes the next freed key", () => {
	const a = s("a", 1, "working"), b = s("b", 1, "working");
	const r1 = run({}, [a, b], 0, 1);
	assert.equal(slotOf(r1.slots, a), 0);
	const r2 = run(r1.slots, [b], 1, 1, new Set([on("a"), on("b")])); // a removed (claude rm), its sandbox still online
	assert.equal(slotOf(r2.slots, b), 0);
});

test("a key removed from the deck releases its session", () => {
	const a1 = s("a", 1), a2 = s("a", 2);
	const r1 = run({}, [a1, a2], 0, 2);
	const r2 = run(r1.slots, [a1, a2], 1, 1);
	assert.equal(slotOf(r2.slots, a1), 0);
	assert.equal(slotOf(r2.slots, a2), null);
	assert.equal(r2.waiting.length, 1);
});

test("slot map survives a JSON round trip (persistence)", () => {
	const a1 = s("a", 1, "done");
	const r1 = run({}, [a1], 0);
	const again = run(JSON.parse(JSON.stringify(r1.slots)), [a1], 1);
	assert.deepEqual(again.slots, run(r1.slots, [a1], 1).slots);
});

// ── the Sessions key (experiment) ──

test("recall: hidden sessions onto free keys — blocked, working, then newest first; X starts again now", () => {
	// Finished at first sight (after a reboot): tracked, no key. Started at 1, 2, 3; seen together at T0.
	const T0 = 100 * MIN;
	const d1 = s("a", 1, "done"), d2 = s("a", 2, "done"), d3 = s("a", 3, "failed"), w = s("a", 4, "working");
	const r1 = run({}, [d1, d2, d3, w], T0, 3);
	assert.equal(slotOf(r1.slots, w), 0);
	assert.deepEqual([d1, d2, d3].map((x) => slotOf(r1.slots, x)), [null, null, null]);
	const later = T0 + 2 * X;
	const { slots, placed } = recall(r1.slots, 3, later);
	assert.equal(placed, 2, "two free keys");
	assert.deepEqual([d3, d2, d1].map((x) => slotOf(slots, x)), [1, 2, null], "newest started first");
	assert.equal(slots[d3.sessionId].inactiveSince, later, "X restarts at the press");
	const r2 = run(slots, [d1, d2, d3, w], later + X - 1, 3);
	assert.equal(slotOf(r2.slots, d3), 1, "kept within X of the press");
	const r3 = run(r2.slots, [d1, d2, d3, w], later + X, 3);
	assert.equal(slotOf(r3.slots, d3), null, "freed again at X");
});

test("recall: a blocked session waiting for a key comes first; no free key, nothing changes", () => {
	const w1 = s("a", 1), w2 = s("a", 2), b = s("a", 3, "blocked"), d = s("a", 4, "done");
	const r1 = run({}, [w1, w2, d], 0, 2); // d: finished at first sight, no key
	const r2 = run(r1.slots, [w1, w2, b, d], 1, 2); // keys full: b waits
	assert.equal(slotOf(r2.slots, b), null);
	assert.deepEqual(recall(r2.slots, 2, 2), { slots: r2.slots, placed: 0 }, "no free key");
	const r3 = run(r2.slots, [{ ...w1, state: "done" }, w2, b, d], 3, 2);
	const r4 = run(r3.slots, [{ ...w1, state: "done" }, w2, b, d], 3 + X, 2); // w1 freed by X; b takes it at once
	assert.equal(slotOf(r4.slots, b), 0, "assign itself gives a waiting live session the freed key");
	const { slots } = recall({ ...r4.slots, [b.sessionId]: { ...r4.slots[b.sessionId], slot: null } }, 2, 4 + X);
	assert.equal(slotOf(slots, b), 0, "blocked first, ahead of the finished ones");
});

test("recall: an offline session (stopped sandbox) comes back offline, and keeps its key while recalled", () => {
	const a = s("a", 1, "working");
	const r1 = run({}, [a], 0, 2);
	const r2 = run(r1.slots, [], X, 2, new Set()); // sandbox stopped: offline from X
	const r3 = run(r2.slots, [], 3 * X, 2, new Set()); // freed after X offline
	assert.equal(slotOf(r3.slots, a), null);
	const { slots } = recall(r3.slots, 2, 4 * X);
	assert.equal(slotOf(slots, a), 0);
	assert.equal(slots[a.sessionId].state, "offline");
	assert.equal(slotOf(run(slots, [], 4 * X + 1, 2, new Set()).slots, a), 0);
});

test("overview: all sessions, per state, hidden, what a press would place, and the alert", () => {
	const w = s("a", 1), b = s("a", 2, "blocked"), d1 = s("a", 3, "done"), d2 = s("a", 4, "stopped");
	const r1 = run({}, [w, d1, d2], 0, 2); // d1, d2 finished at first sight: hidden
	const r2 = run(r1.slots, [w, b, d1, d2], 1, 2); // b takes the second key
	assert.deepEqual(overview(r2.slots, 2), { total: 4, blocked: 1, working: 1, finished: 2, offline: 0, hidden: 2, place: 0, alert: false });
	assert.deepEqual(overview(r2.slots, 3).place, 1, "one more key: one to place");
	const hiddenBlocked = { ...r2.slots, [b.sessionId]: { ...r2.slots[b.sessionId], slot: null } };
	assert.equal(overview(hiddenBlocked, 2).alert, true);
});

test("renderOverview (E3): lit with +N when a press has work; quiet and saying why when it hasn't", () => {
	const svg = (img: string) => Buffer.from(img.split(",")[1], "base64").toString();
	const o = { total: 14, blocked: 0, working: 3, finished: 9, offline: 2, hidden: 9, place: 5, alert: false };
	const lit = svg(renderOverview(o));
	assert.match(lit, /fill="#1f6feb"/, "blue key");
	assert.match(lit, />\+5</);
	assert.match(lit, />14 sessions</);
	assert.match(lit, />of 9 hidden</);
	assert.match(svg(renderOverview({ ...o, blocked: 1, alert: true })), /fill="#d29922"/, "yellow while a blocked one is hidden");
	const full = svg(renderOverview({ ...o, place: 0 }));
	assert.match(full, /fill="#0d1117"/, "dark: a press does nothing");
	assert.match(full, />deck full</);
	assert.match(full, />9 hidden</);
	assert.doesNotMatch(full, /\+\d/);
	assert.match(svg(renderOverview({ ...o, place: 0, alert: true })), /stroke="#d29922"/, "full deck, blocked hidden: yellow border");
	assert.match(svg(renderOverview({ ...o, hidden: 0, place: 0 })), />all on keys</);
	assert.match(svg(renderOverview({ total: 0, blocked: 0, working: 0, finished: 0, offline: 0, hidden: 0, place: 0, alert: false })), />no sessions</);
	assert.match(svg(renderOverview({ ...o, total: 1, hidden: 1, place: 1 })), />1 session</, "singular");
});

test("renderPlaced: a green check and how many were placed", () => {
	const svg = Buffer.from(renderPlaced(5).split(",")[1], "base64").toString();
	assert.match(svg, />5 placed</);
	assert.match(svg, /stroke="#3fb950"/);
});
