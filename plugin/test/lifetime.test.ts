// Environment lifetime rules (core/lifetime.ts). X = 1000 ms, sleep grace 90 ms.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, newLife, type EnvLife, type LifetimeConfig } from "../src/core/lifetime.ts";

const cfg: LifetimeConfig = { idleMs: 1000, idleStop: true, sleepGraceMs: 90 };
const running = (lastUsedAt = 0) => ({ name: "a", status: "running", lastUsedAt });
const stopped = { name: "a", status: "stopped", lastUsedAt: 0 };
const life = (p: Partial<EnvLife> = {}): EnvLife => ({ ...newLife(0), ...p });
const act = (...a: Parameters<typeof decide>) => decide(...a).action;

test("first sight of a running environment: watch; a stopped one: never (exec would wake it)", () => {
	assert.equal(act(running(), life(), 0, 0, undefined, cfg), "watch");
	assert.equal(act(stopped, life(), 0, 0, undefined, cfg), "hold");
	assert.equal(act(stopped, life({ idleStoppedAt: 5 }), 0, 0, 3, cfg), "hold", "not even with clients");
});

test("listed stopped while our execs still run: hold, don't stop them (they end with it; the status can flicker)", () => {
	assert.equal(act(stopped, life(), 5000, 2, undefined, cfg), "hold");
});

test("watching: kept while a session was live within X, without asking for clients", () => {
	assert.equal(act(running(), life({ lastLiveAt: 0 }), 999, 2, undefined, cfg), "watch");
});

test("watching, X passed: asks how many clients hold the environment", () => {
	assert.equal(act(running(), life(), 1000, 2, undefined, cfg), "ask");
});

test("X passed, others hold it too: keep watching (stopping lets nothing sleep)", () => {
	const d = decide(running(), life(), 1000, 2, 4, cfg);
	assert.equal(d.action, "watch");
	assert.match(d.note ?? "", /2 other client/);
});

test("X passed, only our execs hold it: idle stop, so it can sleep", () => {
	const d = decide(running(), life(), 1000, 2, 2, cfg);
	assert.equal(d.action, "idle");
	assert.equal(d.life.idleStoppedAt, 1000);
});

test("X passed, client count unknown: keep watching (a blind deck is worse than a missed sleep)", () => {
	assert.equal(act(running(), life(), 1000, 1, null, cfg), "watch");
});

test("a host without idle stops, or an environment known not to sleep: never stopped", () => {
	assert.equal(act(running(), life(), 5000, 1, 1, { ...cfg, idleStop: false }), "watch");
	assert.equal(act(running(), life({ staysUp: true }), 5000, 1, 1, cfg), "watch");
});

test("idle-stopped: re-armed when someone attaches", () => {
	const d = decide(running(), life({ idleStoppedAt: 1000 }), 1030, 0, 1, cfg);
	assert.equal(d.action, "watch");
	assert.deepEqual([d.life.idleStoppedAt, d.life.lastLiveAt, d.life.staysUp], [null, 1030, false], "a fresh X");
});

test("idle-stopped: re-armed when used since (an exec that came and went, e.g. a dispatched bg session)", () => {
	assert.equal(act(running(1001), life({ idleStoppedAt: 1000 }), 1030, 0, undefined, cfg), "watch", "no need to ask");
	assert.equal(act(running(1000), life({ idleStoppedAt: 1000 }), 1030, 0, undefined, cfg), "ask", "equal is not newer");
});

test("idle-stopped, nobody on it: waits for it to sleep", () => {
	assert.equal(act(running(), life({ idleStoppedAt: 1000 }), 1030, 0, 0, cfg), "idle");
	assert.equal(act(running(), life({ idleStoppedAt: 1000 }), 1030, 0, null, cfg), "idle", "unknown: wait too");
});

test("idle-stopped but still running after the grace: it doesn't sleep; watched with no more idle stops", () => {
	const d = decide(running(), life({ idleStoppedAt: 1000 }), 1090, 0, 0, cfg);
	assert.equal(d.action, "watch");
	assert.equal(d.life.staysUp, true);
	assert.equal(act(running(), d.life, 1090 + 5000, 1, 1, cfg), "watch", "never idle-stopped again");
	const again = decide(stopped, d.life, 9000, 0, undefined, cfg).life;
	assert.equal(again.staysUp, false, "until seen stopped");
});

test("seen stopped: forgets the idle stop, so starting it again means watching it again", () => {
	const l = decide(stopped, life({ idleStoppedAt: 1000 }), 2000, 0, undefined, cfg).life;
	assert.equal(act(running(0), l, 3000, 0, undefined, cfg), "watch");
});

test("the watcher ended on its own (not idle-stopped): watch again (the controller backs off)", () => {
	assert.equal(act(running(), life({ idleStoppedAt: null }), 50, 0, undefined, cfg), "watch");
});
