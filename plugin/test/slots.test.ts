import { test } from "node:test";
import assert from "node:assert/strict";
import { assign, dismissSlot, orderSlots, swapSlots, undismissSlot, type SlotMap } from "../src/core/slots.ts";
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

test("dismissSlot: off its key and kept off while still reported live; reported not live, or its origin offline, it comes back once it runs", () => {
	const a1 = s("a", 1), a2 = s("a", 2);
	const d = dismissSlot(run({}, [a1]).slots, a1.sessionId);
	assert.deepEqual([slotOf(d, a1), d[a1.sessionId].dismissed], [null, true]);
	assert.equal(dismissSlot(d, a1.sessionId), d, "already off its key: unchanged");
	const r1 = run(d, [a1, a2], 1);
	assert.deepEqual([slotOf(r1.slots, a1), slotOf(r1.slots, a2)], [null, 0], "still live: no key; its old key goes to another");
	const stopped = run(r1.slots, [{ ...a1, state: "stopped" }, a2], 2).slots;
	assert.equal(stopped[a1.sessionId].dismissed, undefined, "reported stopped: the dismissal took");
	assert.equal(slotOf(run(stopped, [a1, a2], 3).slots, a1), 1, "live again (resumed): back on a free key");

	const off = run(r1.slots, [], 2, 4, new Set()).slots; // its origin went offline before any stop was reported
	assert.equal(off[a1.sessionId].dismissed, undefined, "no longer followed: the mark goes");
	assert.equal(slotOf(run(off, [a1, a2], 3).slots, a1), 1, "reported running when back: on a key again");
});

test("dismissSlot on a session that doesn't run: simply released (no flag); undismissSlot puts a live one back in the running", () => {
	const d1 = s("d", 1, "done"), a1 = s("a", 1);
	const done = run(run({}, [{ ...d1, state: "working" }]).slots, [d1], 1).slots;
	assert.deepEqual(dismissSlot(done, d1.sessionId)[d1.sessionId], { ...done[d1.sessionId], slot: null });
	const off = dismissSlot(run({}, [a1]).slots, a1.sessionId);
	assert.equal(slotOf(run(undismissSlot(off, a1.sessionId), [a1], 1).slots, a1), 0, "its stop failed: back on a key");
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
