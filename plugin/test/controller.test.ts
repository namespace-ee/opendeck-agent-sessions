// Controller rules with fake host/agent/UI adapters and a fake clock (spec: "Sandbox lifetime", heartbeat;
// architecture: feeds per host/env/agent, attach = UI ∘ host ∘ agent).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Controller, type Deps, type Persisted } from "../src/controller.ts";
import type { AgentAdapter, FeedSink } from "../src/agents/agent.ts";
import type { HostAdapter } from "../src/hosts/host.ts";
import type { UiAdapter } from "../src/ui/ui.ts";
import type { AgentSession, SessionState } from "../src/core/types.ts";

const MIN = 60_000;

interface FakeFeed { agent: string; env: string; sink: FeedSink; alive: boolean; silent: boolean; onExit: (c: number | null) => void }

function setup(
	status = "running",
	opts: { agents?: string[]; present?: string[]; idleStop?: boolean; heartbeatMs?: number; noClients?: boolean } = {},
) {
	let present = opts.present ?? opts.agents ?? ["claude"];
	const detections: string[] = [];
	let now = 1_000_000;
	let lastUsed = now;
	let sbStatus = status;
	let others = 0; // clients besides our feeds (attach windows, shells)
	let clientsUnknown = false;
	const clientCalls: number[] = [];
	const started: string[] = [];
	const stopped: string[] = [];
	const watchers: FakeFeed[] = [];
	const opened: Array<{ title: string; argv: string[] }> = [];
	let persisted: Persisted = {};
	const host: HostAdapter = {
		id: "fh",
		policy: { idleStop: opts.idleStop ?? true, agentSetup: "auto" },
		list: async () => [{ name: "a", status: sbStatus, lastUsedAt: lastUsed }],
		// Like `sbx inspect`: every live exec counts, our feeds included.
		clients: opts.noClients ? undefined : async () => {
			clientCalls.push(now);
			return clientsUnknown ? null : others + watchers.filter((w) => w.alive).length;
		},
		label: (env) => `[${env}]`,
		// Only command the controller runs itself: agent detection. Answers like the real script would.
		run: async (env, argv) => {
			detections.push(env);
			const script = argv.at(-1) ?? "";
			return { code: 0, stdout: present.filter((a) => script.includes(`echo ${a}`)).join("\n") + "\n", stderr: "" };
		},
		spawn: () => { throw new Error("agents in these tests don't spawn"); },
		interactiveArgv: (env, argv) => ["host-exec", env, ...argv],
	};
	const agent = (id: string): AgentAdapter => ({
		id,
		detectCmd: "true",
		heartbeatMs: opts.heartbeatMs ?? 3 * MIN,
		setup: async () => ({ ok: true }),
		start: (_h, env, _o, sink) => {
			started.push(env);
			const w: FakeFeed = { agent: id, env, sink, alive: true, silent: false, onExit: (c) => { w.alive = false; sink.exit(c); } };
			watchers.push(w);
			return { stop: () => { stopped.push(env); w.onExit(143); } };
		},
		attachArgv: (sid) => [`${id}-attach`, sid],
	});
	const ui: UiAdapter = {
		id: "fui",
		open: async (title, argv) => { opened.push({ title, argv }); return `w:${opened.length}`; },
		isOpen: () => false,
		refresh: async () => {},
		close: () => {},
		focus: async () => {},
		setTitle: async () => {},
		setAttention: async () => {},
		windowTitle: (a, b, c) => `${a} • ${b} • ${c}`,
	};
	const deps: Deps = {
		now: () => now,
		setImage: () => {},
		showAlert: () => {},
		persist: (p) => { persisted = p; },
		log: (m) => process.env.DECK_TEST_LOG && console.log("LOG", m),
		hosts: [host],
		agents: (opts.agents ?? ["claude"]).map(agent),
		ui,
	};
	const c = new Controller(deps);
	const session = (id: string, state: string): AgentSession => ({ id, sessionId: `${id}-uuid`, name: id, startedAt: 1, state: state as SessionState });
	const snap = (state: string, w: FakeFeed = watchers.at(-1)!, id = "s1") => w.sink.snapshot([session(id, state)]);
	return {
		c, started, stopped, watchers, snap, opened, detections, clientCalls,
		setOthers: (n: number) => { others = n; },
		setClientsUnknown: (u: boolean) => { clientsUnknown = u; },
		persisted: () => persisted,
		setPresent: (a: string[]) => { present = a; },
		// Like a real feed, live ones send a heartbeat every 3 min of (fake) time unless made silent.
		advance: (ms: number) => {
			const end = now + ms;
			while (now < end) {
				now = Math.min(end, now + 3 * MIN);
				for (const w of watchers) if (w.alive && !w.silent) w.sink.heartbeat();
			}
		},
		use: () => { lastUsed = now; },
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

test("a session that stays working past X without a new snapshot keeps its feed (heartbeats count)", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("working"); // then nothing changes for a long tool call: heartbeats only
	r.advance(90 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "not idle-stopped while working");
	r.snap("done");
	r.advance(30 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a"], "idle stop X after it finished");
	r.c.stop();
});

/** Runs to the point where X has passed with nothing live (feed for "a" running, done session). */
async function pastX(r: ReturnType<typeof setup>) {
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("done");
	r.advance(30 * MIN);
}

test("clients are only asked for once X has passed with nothing live", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("working");
	r.advance(20 * MIN);
	await r.c.tick();
	r.snap("done");
	r.advance(29 * MIN);
	await r.c.tick();
	assert.deepEqual(r.clientCalls, []);
	r.c.stop();
});

test("X passed but someone else holds the sandbox (an attach window): keeps watching", async () => {
	const r = setup();
	r.setOthers(1);
	await pastX(r);
	await r.c.tick();
	r.advance(60 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, []);
	r.setOthers(0); // window closed
	r.advance(1000);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a"], "the feed was all that held it: idle stop");
	r.c.stop();
});

test("client count unknown, or a host that can't tell: keeps watching", async () => {
	const r = setup();
	r.setClientsUnknown(true);
	await pastX(r);
	await r.c.tick();
	assert.deepEqual(r.stopped, []);
	r.c.stop();

	const n = setup("running", { noClients: true });
	await pastX(n);
	await n.c.tick();
	assert.deepEqual(n.stopped, []);
	n.c.stop();
});

test("two agents: both feeds count as ours; idle stop stops both", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await pastX(r);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a", "a"]);
	r.c.stop();
});

test("after an idle stop the sandbox sleeps: nothing restarts it; started again, it is watched", async () => {
	const r = setup();
	await pastX(r);
	await r.c.tick(); // idle stop
	r.setStatus("stopped");
	r.advance(60 * MIN);
	await r.c.tick();
	assert.equal(r.started.length, 1, "never exec into a stopped sandbox");
	r.setStatus("running"); // someone started it
	r.advance(1000);
	await r.c.tick();
	assert.equal(r.started.length, 2);
	r.c.stop();
});

test("after an idle stop: re-armed as soon as someone attaches", async () => {
	const r = setup();
	await pastX(r);
	await r.c.tick(); // idle stop
	r.advance(30_000);
	await r.c.tick();
	assert.equal(r.started.length, 1, "still running, nobody on it: waiting for it to sleep");
	r.setOthers(1);
	r.advance(30_000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "re-armed");
	r.c.stop();
});

test("after an idle stop: re-armed when used since (an exec that came and went)", async () => {
	const r = setup();
	await pastX(r);
	await r.c.tick(); // idle stop
	r.advance(10_000);
	r.use();
	r.advance(10_000);
	await r.c.tick();
	assert.equal(r.started.length, 2);
	r.c.stop();
});

test("still running 90 s after an idle stop with nobody on it: it doesn't sleep; watched, no more idle stops", async () => {
	const r = setup();
	await pastX(r);
	await r.c.tick(); // idle stop
	r.advance(89_000);
	await r.c.tick();
	assert.equal(r.started.length, 1);
	r.advance(1000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "re-armed");
	r.advance(5 * 60 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a"], "no second idle stop: no cycling");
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

test("the hung-feed grace follows the agent's own heartbeat interval", async () => {
	const r = setup("running", { heartbeatMs: 10 * MIN });
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.snap("working");
	r.watchers[0].silent = true;
	r.advance(20 * MIN + 29_000); // a 3-min agent would have been replaced long ago
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "within 2 × 10 min + 30 s");
	r.advance(2000);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a"]);
	r.c.stop();
});

test("a short press opens the UI on the host's interactive wrapper around the agent's attach command", async () => {
	const r = setup();
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.snap("working");
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.opened, [{ title: "[a] • s1 • working", argv: ["host-exec", "a", "claude-attach", "s1"] }]);
	assert.deepEqual(r.persisted().windows, { "s1-uuid": "w:1" }, "window handle saved as the UI returned it");
	r.c.stop();
});

test("two agents in one environment: one feed each, tagged with their agent", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("k1", 0, 1);
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	assert.deepEqual(r.watchers.map((w) => w.agent), ["claude", "codex"]);
	r.snap("working", r.watchers[0], "c1");
	r.snap("blocked", r.watchers[1], "x1");
	const slots = r.persisted().slots!;
	assert.deepEqual([slots["c1-uuid"].agent, slots["x1-uuid"].agent], ["claude", "codex"]);
	assert.deepEqual([slots["c1-uuid"].host, slots["x1-uuid"].env], ["fh", "a"]);
	r.c.stop();
});

test("one feed dying turns only its own sessions offline", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("k1", 0, 1);
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.snap("working", r.watchers[0], "c1");
	r.snap("working", r.watchers[1], "x1");
	r.watchers[1].onExit(1);
	const slots = r.persisted().slots!;
	assert.equal(slots["c1-uuid"].state, "working");
	assert.equal(slots["x1-uuid"].state, "offline");
	r.c.stop();
});

test("only agents installed in the environment get a feed; none installed, no feed", async () => {
	const r = setup("running", { agents: ["claude", "codex"], present: ["codex"] });
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	await r.c.tick();
	assert.deepEqual(r.watchers.map((w) => w.agent), ["codex"]);
	assert.equal(r.detections.length, 1, "detected once while it keeps running");
	r.c.stop();

	const n = setup("running", { present: [] });
	n.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await n.c.tick();
	assert.deepEqual(n.started, [], "no agent: nothing to exec");
	n.c.stop();
});

test("detection runs again after the environment restarts", async () => {
	const r = setup("running", { agents: ["claude", "codex"], present: ["claude"] });
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	assert.deepEqual(r.watchers.map((w) => w.agent), ["claude"]);
	r.setStatus("stopped");
	r.watchers[0].onExit(1); // the sandbox stopped under it
	await r.c.tick();
	r.setPresent(["claude", "codex"]); // codex installed meanwhile
	r.setStatus("running");
	r.advance(10_000);
	await r.c.tick();
	assert.equal(r.detections.length, 2);
	assert.deepEqual(r.watchers.slice(1).map((w) => w.agent).sort(), ["claude", "codex"]);
	r.c.stop();
});

test("a host with idleStop off never stops a feed for idleness", async () => {
	const r = setup("running", { idleStop: false });
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30 } });
	await r.c.tick();
	r.snap("done");
	r.advance(120 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, []);
	r.c.stop();
});
