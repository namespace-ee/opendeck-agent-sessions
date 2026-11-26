import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, noteSnapshot, type WatcherState } from "../src/core/lifetime.ts";

const cfg = { idleMs: 1000, restartBackoffMs: 100, idleStop: true };
const running = (lastUsedAt = 0) => ({ name: "a", status: "running", lastUsedAt });
const stopped = { name: "a", status: "stopped", lastUsedAt: 0 };
const w = (p: Partial<WatcherState>): WatcherState => ({ running: false, lastLiveAt: 0, idleStoppedAt: null, exitedAt: null, ...p });

test("starts a watcher on first sight of a running sandbox", () => {
	assert.equal(decide(running(), undefined, 0, cfg), "start");
});

test("never starts on a stopped sandbox (sbx exec would wake it)", () => {
	assert.equal(decide(stopped, undefined, 0, cfg), "none");
	assert.equal(decide(stopped, w({ exitedAt: 0 }), 10_000, cfg), "none");
});

test("keep-alive while live; idle stop after X without a live session", () => {
	assert.equal(decide(running(), w({ running: true, lastLiveAt: 0 }), 999, cfg), "none");
	assert.equal(decide(running(), w({ running: true, lastLiveAt: 0 }), 1000, cfg), "stop");
	const refreshed = noteSnapshot(w({ running: true, lastLiveAt: 0 }), true, 900);
	assert.equal(decide(running(), refreshed, 1500, cfg), "none");
	assert.equal(noteSnapshot(refreshed, false, 1600).lastLiveAt, 900);
});

test("re-arm only when last_used_at moves past the idle stop", () => {
	const idle = w({ idleStoppedAt: 5000 });
	assert.equal(decide(running(4000), idle, 6000, cfg), "none");
	assert.equal(decide(running(5000), idle, 6000, cfg), "none", "equal is not newer");
	assert.equal(decide(running(5001), idle, 6000, cfg), "start");
});

test("watcher that exited on its own restarts after a backoff", () => {
	const exited = w({ exitedAt: 1000 });
	assert.equal(decide(running(), exited, 1050, cfg), "none");
	assert.equal(decide(running(), exited, 1100, cfg), "start");
});
