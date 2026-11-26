// Controller lifetime rules with fake deps and a fake clock (spec: "Sandbox lifetime", heartbeat).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller, type Deps } from "../src/controller.ts";

const MIN = 60_000;

function setup(status = "running") {
	let now = 1_000_000;
	let lastUsed = new Date(now).toISOString();
	let sbStatus = status;
	const started: string[] = [];
	const stopped: string[] = [];
	const watchers: Array<{ onLine: (l: string) => void; onExit: (c: number | null) => void; alive: boolean; silent?: boolean }> = [];
	const deps: Deps = {
		now: () => now,
		setImage: () => {},
		showAlert: () => {},
		persist: () => {},
		log: (m) => process.env.DECK_TEST_LOG && console.log("LOG", m),
		sbxLs: async () => JSON.stringify([{ name: "a", status: sbStatus, last_used_at: lastUsed }]),
		installHooks: async () => ({ ok: true }),
		startWatcher: (sb, onLine, onExit) => {
			started.push(sb);
			const w = { onLine, onExit: (c: number | null) => { w.alive = false; onExit(c); }, alive: true, silent: false };
			watchers.push(w);
			return { stop: () => { stopped.push(sb); w.onExit(143); } };
		},
		isWindow: () => false,
		openAttach: () => undefined,
		closeWindow: () => {},
		focusWindow: async () => {},
		setWindowTitle: async () => {},
		setAttention: async () => {},
		windowTitle: (a, b, c) => `${a} • ${b} • ${c}`,
	};
	const c = new Controller(deps);
	const snap = (state: string) =>
		watchers.at(-1)!.onLine(JSON.stringify({ t: "snap", at: now, sessions: [{ id: "s1", sessionId: "s1-uuid", name: "s1", startedAt: 1, state }] }));
	return {
		c, started, stopped, watchers, snap,
		// Like a real watcher, live ones print a heartbeat every 3 min of (fake) time unless made silent.
		advance: (ms: number) => {
			const end = now + ms;
			while (now < end) {
				now = Math.min(end, now + 3 * MIN);
				for (const w of watchers) if (w.alive && !w.silent) w.onLine(JSON.stringify({ t: "hb", at: now }));
			}
		},
		use: () => { lastUsed = new Date(now).toISOString(); },
		setStatus: (s: string) => { sbStatus = s; },
	};
}

test("starts one watcher for a running sandbox, none for a stopped one", async () => {
	const r = setup("running");
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	await r.c.tick();
	assert.deepEqual(r.started, ["a"]);
	r.c.stop();

	const s = setup("stopped");
	s.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await s.c.tick();
	assert.deepEqual(s.started, [], "never exec into a stopped sandbox");
	s.c.stop();
});

test("keep-alive while a session is live; idle stop after X without one", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("working");
	r.advance(40 * MIN);
	r.snap("working"); // still live: refreshes keep-alive
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "kept while working");
	r.snap("done");
	r.advance(29 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "within X");
	r.advance(1 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a"], "idle stop at X");
	r.c.stop();
});

test("after an idle stop: no restart until the sandbox is used again (re-arm)", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("done");
	r.advance(30 * MIN);
	await r.c.tick(); // idle stop
	r.advance(5 * MIN);
	await r.c.tick();
	assert.equal(r.started.length, 1, "not restarted while unused");
	r.use(); // someone attached / ran something: last_used_at moves
	r.advance(1000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "re-armed");
	r.c.stop();
});

test("a watcher that dies on its own restarts after the backoff, if the sandbox still runs", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.watchers[0].onExit(1);
	r.advance(1000);
	await r.c.tick();
	assert.equal(r.started.length, 1, "within backoff");
	r.advance(5000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "restarted");
	r.watchers[1].onExit(1);
	r.setStatus("stopped");
	r.advance(10_000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "not restarted once the sandbox stopped");
	r.c.stop();
});

test("after an unexpected watcher end, the restart comes right after the backoff, not at the next round", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 600 } }); // next regular round is 10 min away
	await r.c.tick();
	r.watchers[0].onExit(1);
	r.advance(6000); // fake clock past the 5 s backoff
	await new Promise((res) => setTimeout(res, 5600)); // the scheduled restart fires after ~5.2 s real time
	assert.equal(r.started.length, 2, "restarted without waiting for the 10 min round");
	r.c.stop();
});

test("a watcher with no heartbeat for 2 refreshes + 30 s is replaced", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.snap("working");
	r.watchers[0].silent = true; // hung exec: no more lines
	r.advance(6 * MIN + 29_000);
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "within grace");
	r.advance(2000);
	await r.c.tick(); // stops the hung one
	assert.deepEqual(r.stopped, ["a"]);
	r.advance(6000);
	await r.c.tick(); // backoff over: new one
	assert.equal(r.started.length, 2);
	r.c.stop();
});
