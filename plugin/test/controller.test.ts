// Controller rules with fake host/agent/UI adapters and a fake clock (spec: "Sandbox lifetime", heartbeat;
// architecture: one environment watcher per environment, a channel per stream agent while it is up).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { Controller, validateSettings, type Deps, type Persisted } from "../src/controller.ts";
import type { AgentAdapter, ChannelSink } from "../src/agents/agent.ts";
import type { HostAdapter } from "../src/hosts/host.ts";
import type { UiAdapter } from "../src/ui/ui.ts";
import type { AgentSession, SessionState } from "../src/core/types.ts";
import type { Proc } from "../src/sys/proc.ts";

const MIN = 60_000;

interface FakeWatcher { env: string; argv: string[]; stdout: PassThrough; stdin: string[]; alive: boolean; silent: boolean; exit: (c: number | null) => void }
interface FakeChannel { agent: string; env: string; sink: ChannelSink; alive: boolean; silent: boolean; exit: (c: number | null) => void }

const session = (id: string, state: string): AgentSession => ({ id, sessionId: `${id}-uuid`, name: id, startedAt: 1, state: state as SessionState });

/** Agents: "claude" is a line agent, "codex" a stream agent (as the real ones). */
function setup(status = "running", opts: { agents?: string[]; idleStop?: boolean; heartbeatMs?: number; watcherRefreshMs?: number; noClients?: boolean; slowStop?: boolean; hosts?: string[]; watcherDirFails?: boolean } = {}) {
	const ids = opts.agents ?? ["claude"];
	let now = 1_000_000;
	let lastUsed = now;
	let sbStatus = status;
	let others = 0; // clients besides ours (attach windows, shells)
	let clientsUnknown = false;
	const clientCalls: number[] = [];
	const started: string[] = []; // env of every watcher started
	const startedOn: string[] = []; // its host
	// Hold list() / clients() open, to turn a host off while one is in flight.
	let listGate: Promise<void> | undefined;
	const listCalls: string[] = [];
	let clientsGate: Promise<void> | undefined;
	const gate = (set: (p: Promise<void> | undefined) => void) => { let open!: () => void; set(new Promise<void>((r) => (open = r))); return () => { set(undefined); open(); }; };
	const stopped: string[] = []; // "a" for a watcher, "a:codex" for a channel
	const watchers: FakeWatcher[] = [];
	const channels: FakeChannel[] = [];
	const opened: Array<{ title: string; argv: string[] }> = [];
	let persisted: Persisted = {};
	const live = () => watchers.filter((w) => w.alive).length + channels.filter((c) => c.alive).length;
	const mkHost = (hid: string): HostAdapter => ({
		id: hid,
		name: `Fake ${hid}`,
		policy: { idleStop: opts.idleStop ?? true },
		list: async () => {
			listCalls.push(hid);
			if (listGate) await listGate;
			return [{ name: "a", status: sbStatus, lastUsedAt: lastUsed }];
		},
		// Like `sbx inspect`: every live exec counts, ours included.
		clients: opts.noClients ? undefined : async () => {
			clientCalls.push(now);
			if (clientsGate) await clientsGate;
			return clientsUnknown ? null : others + live();
		},
		label: (env) => `[${env}]`,
		spawn: (env, argv): Proc => {
			started.push(env);
			startedOn.push(hid);
			const stdin: string[] = [];
			let onExit: (c: number | null) => void = () => {};
			const w: FakeWatcher = {
				env, argv, stdin, stdout: new PassThrough(), alive: true, silent: false,
				exit: (c) => { if (!w.alive) return; w.alive = false; onExit(c); },
			};
			watchers.push(w);
			return {
				stdin: new Writable({ write(chunk, _e, cb) { stdin.push(String(chunk)); cb(); } }),
				stdout: w.stdout,
				onExit: (cb) => { onExit = cb; },
				stop: () => { stopped.push(env); if (!opts.slowStop) w.exit(143); },
			};
		},
		interactiveArgv: (env, argv) => ["host-exec", env, ...argv],
		watcherDir: async (env) => {
			if (opts.watcherDirFails) throw new Error("no tar");
			return `/w/${hid}/${env}`;
		},
	});
	const agent = (id: string): AgentAdapter =>
		id === "codex"
			? {
				id, kind: "stream", heartbeatMs: opts.heartbeatMs ?? 3 * MIN,
				open: (_h, env, _o, sink) => {
					const ch: FakeChannel = { agent: id, env, sink, alive: true, silent: false, exit: (c) => { if (!ch.alive) return; ch.alive = false; sink.exit(c); } };
					channels.push(ch);
					// slowStop: like a real proxy, it exits a moment after being told to (the test calls exit)
					return { stop: () => { stopped.push(`${env}:${id}`); if (!opts.slowStop) ch.exit(143); } };
				},
				attachArgv: (sid) => [`${id}-attach`, sid],
			}
			: { id, kind: "line", sessions: (raw) => raw as AgentSession[], attachArgv: (sid) => [`${id}-attach`, sid] };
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
		hosts: (opts.hosts ?? ["fh"]).map(mkHost),
		agents: ids.map(agent),
		watcherRefreshMs: opts.watcherRefreshMs,
		ui,
	};
	const c = new Controller(deps);
	/** A line from the environment watcher (readline handles it synchronously). */
	const say = (o: object, w: FakeWatcher = watchers.at(-1)!) => { w.stdout.emit("data", Buffer.from(JSON.stringify(o) + "\n")); };
	const agents = (states: Record<string, string>, w?: FakeWatcher) => say({ t: "agents", states }, w);
	/** Sessions of one agent: a line agent's come from the watcher, a stream agent's from its channel. */
	const snap = (state: string, id = "s1", agentId = ids[0]) => {
		if (agentId === "codex") channels.filter((ch) => ch.alive).at(-1)!.sink.snapshot([session(id, state)]);
		else say({ t: "snap", agent: agentId, sessions: [session(id, state)] });
	};
	return {
		c, ui, started, startedOn, stopped, watchers, channels, opened, clientCalls, say, agents, snap,
		holdList: () => gate((p) => (listGate = p)),
		listCalls,
		holdClients: () => gate((p) => (clientsGate = p)),
		setOthers: (n: number) => { others = n; },
		setClientsUnknown: (u: boolean) => { clientsUnknown = u; },
		persisted: () => persisted,
		// Like the real ones, live watchers and channels send a heartbeat every 3 min of (fake) time unless made silent.
		advance: (ms: number) => {
			const end = now + ms;
			while (now < end) {
				now = Math.min(end, now + 3 * MIN);
				for (const w of watchers) if (w.alive && !w.silent) say({ t: "hb" }, w);
				for (const ch of channels) if (ch.alive && !ch.silent) ch.sink.heartbeat();
			}
		},
		use: () => { lastUsed = now; },
		setStatus: (s: string) => { sbStatus = s; },
	};
}

/** Loaded, first round done, the watcher reporting every agent up. */
async function running(r: ReturnType<typeof setup>, settings: object = {}) {
	r.c.load({ settings: { lsIntervalSeconds: 3600, timeoutMinutes: 30, ...settings } });
	await r.c.tick();
	r.agents({ claude: "up", codex: "up" });
}

test("one watcher for a running sandbox, none for a stopped one", async () => {
	const r = setup("running");
	await running(r);
	await r.c.tick();
	assert.deepEqual(r.started, ["a"]);
	r.c.stop();

	const s = setup("stopped");
	s.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await s.c.tick();
	assert.deepEqual(s.started, [], "never exec into a stopped sandbox");
	s.c.stop();
});

test("the watcher runs env.sh by path from the host's watcher dir, told which agents and its refresh", async () => {
	const r = setup("running", { agents: ["claude", "codex"], watcherRefreshMs: 120_000 });
	await running(r);
	assert.deepEqual(r.watchers[0].argv, ["env", "DECK_AGENTS=claude codex", "DECK_REFRESH=120", "bash", "/w/fh/a/env.sh"]);
	r.c.stop();
});

test("no watcher dir (copy failed): no watcher, tried again after the backoff", async () => {
	const r = setup("running", { watcherDirFails: true });
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	assert.deepEqual(r.started, []);
	r.c.stop();
});

test("keep-alive while a session is live; idle stop after X without one", async () => {
	const r = setup();
	await running(r);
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

test("a session that stays working past X without a new snapshot keeps the watcher (heartbeats count)", async () => {
	const r = setup();
	await running(r);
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

test("a stream agent's session working past X keeps the environment watched (its channel's heartbeats count)", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await running(r);
	r.snap("working", "x1", "codex");
	r.advance(90 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, []);
	r.c.stop();
});

/** Runs to the point where X has passed with nothing live (watcher for "a" running, done session). */
async function pastX(r: ReturnType<typeof setup>) {
	await running(r);
	r.snap("done");
	r.advance(30 * MIN);
}

test("clients are only asked for once X has passed with nothing live", async () => {
	const r = setup();
	await running(r);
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
	assert.deepEqual(r.stopped, ["a"], "the watcher was all that held it: idle stop");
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

test("the watcher and an open channel both count as ours; idle stop ends both", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await pastX(r);
	assert.equal(r.channels.length, 1);
	await r.c.tick();
	assert.deepEqual([...r.stopped].sort(), ["a", "a:codex"]);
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
	await running(r);
	r.watchers[0].exit(1);
	r.advance(1000);
	await r.c.tick();
	assert.equal(r.started.length, 1, "within backoff");
	r.advance(5000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "restarted");
	r.watchers[1].exit(1);
	r.setStatus("stopped");
	r.advance(10_000);
	await r.c.tick();
	assert.equal(r.started.length, 2, "not restarted once the sandbox stopped");
	r.c.stop();
});

test("after an unexpected watcher end, the restart comes right after the backoff, not at the next round", async () => {
	const r = setup();
	await running(r, { lsIntervalSeconds: 600 }); // next regular round is 10 min away
	r.watchers[0].exit(1);
	r.advance(6000); // fake clock past the 5 s backoff
	await new Promise((res) => setTimeout(res, 5600)); // the scheduled restart fires after ~5.2 s real time
	assert.equal(r.started.length, 2, "restarted without waiting for the 10 min round");
	r.c.stop();
});

test("a watcher with no heartbeat for 2 refreshes + 30 s is replaced", async () => {
	const r = setup();
	await running(r);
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

test("the hung-watcher grace follows the watcher's refresh; a channel's follows its agent's heartbeat", async () => {
	const r = setup("running", { agents: ["claude", "codex"], watcherRefreshMs: 10 * MIN, heartbeatMs: 1 * MIN });
	await running(r);
	r.snap("working", "x1", "codex");
	r.watchers[0].silent = true;
	r.channels[0].silent = true;
	r.advance(2 * MIN + 31_000);
	await r.c.tick();
	assert.deepEqual(r.stopped, ["a:codex"], "channel silent past 2 × 1 min + 30 s: closed");
	assert.deepEqual(r.watchers[0].stdin, ["probe codex\n"], "and the watcher asked whether it is still up");
	r.advance(17 * MIN); // watcher silent 19.5 min in all
	await r.c.tick();
	assert.ok(!r.stopped.includes("a"), "within 2 × 10 min + 30 s");
	r.advance(2 * MIN);
	await r.c.tick();
	assert.ok(r.stopped.includes("a"));
	r.c.stop();
});

test("a short press opens the UI on the host's interactive wrapper around the agent's attach command", async () => {
	const r = setup();
	r.c.keyAppeared("k0", 0, 0);
	await running(r);
	r.snap("working");
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.opened, [{ title: "[a] • s1 • working", argv: ["host-exec", "a", "claude-attach", "s1"] }]);
	assert.deepEqual(r.persisted().windows, { "s1-uuid": "w:1" }, "window handle saved as the UI returned it");
	r.c.stop();
});

test("a short press on a stopped session replaces its open window (its attach client died with the agent); on a live one it only focuses", async () => {
	const r = setup();
	const closed: string[] = [];
	const focused: string[] = [];
	const { ui } = r;
	ui.isOpen = (ref) => ref !== undefined && !closed.includes(ref);
	ui.close = (ref) => { closed.push(ref); };
	ui.focus = async (ref) => { focused.push(ref); };
	const press = async () => {
		r.c.keyDown("k0");
		r.c.keyUp("k0");
		await new Promise((res) => setImmediate(res));
	};
	r.c.keyAppeared("k0", 0, 0);
	await running(r);
	r.snap("working");
	await press(); // opens w:1
	await press();
	assert.deepEqual(focused, ["w:1"], "live session: the open window is focused");
	assert.equal(r.opened.length, 1);
	r.snap("stopped"); // e.g. `claude daemon stop --any`
	await press();
	assert.deepEqual(closed, ["w:1"], "the dead window is closed");
	assert.deepEqual(r.opened.at(-1), { title: "[a] • s1 • stopped", argv: ["host-exec", "a", "claude-attach", "s1"] }, "and a fresh attach opened");
	assert.deepEqual(r.persisted().windows, { "s1-uuid": "w:2" });
	r.c.stop();
});

test("two agents in one environment: sessions tagged with their agent (line agent via the watcher, stream agent via its channel)", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("k1", 0, 1);
	await running(r);
	assert.equal(r.watchers.length, 1, "one watcher for both");
	assert.equal(r.channels.length, 1, "a channel for the stream agent only");
	r.snap("working", "c1", "claude");
	r.snap("blocked", "x1", "codex");
	const slots = r.persisted().slots!;
	assert.deepEqual([slots["c1-uuid"].agent, slots["x1-uuid"].agent], ["claude", "codex"]);
	assert.deepEqual([slots["c1-uuid"].host, slots["x1-uuid"].env], ["fh", "a"]);
	r.c.stop();
});

test("a channel that ends on its own: only its agent goes offline; the watcher is asked to probe; reopened only once it reports up, after the backoff", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("k1", 0, 1);
	await running(r);
	r.snap("working", "c1", "claude");
	r.snap("working", "x1", "codex");
	r.channels[0].exit(1); // e.g. its daemon was killed
	const slots = r.persisted().slots!;
	assert.equal(slots["c1-uuid"].state, "working");
	assert.equal(slots["x1-uuid"].state, "offline");
	assert.deepEqual(r.watchers[0].stdin, ["probe codex\n"]);
	r.advance(6000);
	await r.c.tick();
	assert.equal(r.channels.length, 1, "not reopened before the watcher says it is up again");
	r.agents({ claude: "up", codex: "down" }); // no daemon answers
	await r.c.tick();
	assert.equal(r.channels.length, 1);
	r.agents({ claude: "up", codex: "up" }); // a new daemon
	assert.equal(r.channels.length, 2, "reopened (backoff long over)");
	r.c.stop();
});

test("a stream agent reported down closes its channel; one reported up right after a channel end waits out the backoff", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await running(r);
	r.agents({ claude: "up", codex: "down" });
	assert.deepEqual(r.stopped, ["a:codex"]);
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 2, "closed by us: no backoff");
	r.channels[1].exit(1);
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 2, "within the backoff");
	r.advance(6000);
	await r.c.tick();
	assert.equal(r.channels.length, 3);
	r.c.stop();
});

test("a channel that keeps ending before it reports (daemon answers, proxy fails): reopen backoff doubles; a report resets it", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await running(r);
	const failAndAnswerUp = () => { r.channels.at(-1)!.exit(1); r.agents({ claude: "up", codex: "up" }); };
	failAndAnswerUp(); // 1st failure: 5 s
	r.advance(4000); await r.c.tick(); assert.equal(r.channels.length, 1);
	r.advance(1500); await r.c.tick(); assert.equal(r.channels.length, 2);
	failAndAnswerUp(); // 2nd in a row: 10 s
	r.advance(9000); await r.c.tick(); assert.equal(r.channels.length, 2, "within 10 s");
	r.advance(1500); await r.c.tick(); assert.equal(r.channels.length, 3);
	failAndAnswerUp(); // 3rd: 20 s
	r.advance(19_000); await r.c.tick(); assert.equal(r.channels.length, 3, "within 20 s");
	r.advance(1500); await r.c.tick(); assert.equal(r.channels.length, 4);
	r.snap("working", "x1", "codex"); // it works now
	failAndAnswerUp(); // ended after reporting: back to 5 s
	r.advance(5500); await r.c.tick(); assert.equal(r.channels.length, 5);
	r.c.stop();
});

test("a channel we closed is reopened as soon as it has exited if its agent is up again meanwhile", async () => {
	const r = setup("running", { agents: ["claude", "codex"], slowStop: true });
	await running(r);
	r.agents({ claude: "up", codex: "down" }); // closing; the proxy takes a moment to exit
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 1, "the old one is still exiting");
	r.channels[0].exit(143);
	assert.equal(r.channels.length, 2, "reopened on its exit, not at the next round");
	r.c.stop();
});

test("an idle stop reopens nothing, even if a channel exits before the watcher does", async () => {
	const r = setup("running", { agents: ["claude", "codex"], slowStop: true });
	await pastX(r);
	await r.c.tick(); // idle stop: both told to stop, both still exiting
	r.channels[0].exit(143); // the channel exits first, while the watcher is still there
	assert.equal(r.channels.length, 1, "not reopened");
	r.watchers[0].exit(143);
	r.c.stop();
});

test("an agent that isn't installed gets nothing; installed later, it is picked up by the same watcher", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.agents({ claude: "up", codex: "absent" });
	await r.c.tick();
	assert.equal(r.channels.length, 0);
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 1);
	assert.equal(r.started.length, 1, "no second watcher");
	r.c.stop();
});

test("the watcher ending closes the channels too; they reopen once a new watcher reports", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await running(r);
	r.watchers[0].exit(1);
	assert.deepEqual(r.stopped, ["a:codex"]);
	r.advance(6000);
	await r.c.tick();
	assert.equal(r.channels.length, 1, "new watcher, nothing reported yet");
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 2);
	r.c.stop();
});

test("a host with idleStop off never stops the watcher for idleness", async () => {
	const r = setup("running", { idleStop: false });
	await running(r);
	r.snap("done");
	r.advance(120 * MIN);
	await r.c.tick();
	assert.deepEqual(r.stopped, []);
	r.c.stop();
});

// ── hosts turned on and off in the settings panel ──

test("validateSettings: host toggles are booleans for known hosts; unknown ids dropped, other values rejected", () => {
	assert.deepEqual(validateSettings({ hosts: { sbx: false, local: true, remote: false } }, ["sbx", "local"]), { ok: { hosts: { sbx: false, local: true } }, rejected: [] });
	assert.deepEqual(validateSettings({ hosts: { sbx: "no" } }, ["sbx"]).rejected, ["hosts.sbx must be true or false"]);
	assert.deepEqual(validateSettings({ hosts: [true] }, ["sbx"]).rejected, ["hosts must map host ids to true/false"]);
	assert.deepEqual(validateSettings({ timeoutMinutes: 5 }, ["sbx"]), { ok: { timeoutMinutes: 5 }, rejected: [] });
});

test("turning one host off leaves the others on; every host shows on or off explicitly", () => {
	const r = setup("running", { hosts: ["sbx", "local"] });
	r.c.load({});
	assert.deepEqual(r.c.getSettings().hosts, { sbx: true, local: true });
	r.c.updateSettings({ hosts: { sbx: false } });
	assert.deepEqual(r.c.getSettings().hosts, { sbx: false, local: true });
	r.c.updateSettings({ hosts: { local: false } });
	r.c.updateSettings({ hosts: { sbx: true } }); // the panel sends only the one it changed
	assert.deepEqual(r.c.getSettings().hosts, { sbx: true, local: false }, "local stays off");
	assert.deepEqual(r.persisted().settings?.hosts, { sbx: true, local: false });
	r.c.stop();
});

test("turned off: its watcher and channels stop for good, its keys are freed at once; turned on: watched again", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	await running(r);
	r.snap("working", "c1", "claude");
	assert.equal(r.persisted().slots?.["c1-uuid"]?.slot, 0);
	r.c.updateSettings({ hosts: { fh: false } });
	assert.deepEqual([...r.stopped].sort(), ["a", "a:codex"]);
	assert.equal(r.persisted().slots?.["c1-uuid"], undefined, "key freed, not left offline");
	const lists = r.listCalls.length;
	r.advance(10 * MIN);
	await r.c.tick();
	assert.equal(r.started.length, 1, "no restart, no new watcher while off");
	assert.equal(r.listCalls.length, lists, "not even listed (no sbx ls) while off");
	r.c.updateSettings({ hosts: { fh: true } });
	await r.c.tick();
	await r.c.tick();
	assert.equal(r.started.length, 2, "watched again");
	r.c.stop();
});

test("turned off while its list is in flight: when the list arrives, nothing is created", async () => {
	const r = setup();
	r.c.load({ settings: { lsIntervalSeconds: 3600 } });
	await r.c.tick();
	r.watchers[0].exit(1); // so a later round would want to start one
	r.c.updateSettings({ hosts: { fh: false } });
	r.c.updateSettings({ hosts: { fh: true } });
	const release = r.holdList();
	r.advance(10_000);
	const round = r.c.tick();
	await new Promise((res) => setImmediate(res));
	r.c.updateSettings({ hosts: { fh: false } });
	release();
	await round;
	await new Promise((res) => setImmediate(res));
	await r.c.tick();
	assert.equal(r.started.length, 1, "no watcher for a host turned off mid-list");
	r.c.stop();
});

test("turned off while its client count is in flight: no watcher starts after it", async () => {
	const r = setup();
	await pastX(r);
	await r.c.tick(); // idle stop
	r.setOthers(1); // someone attaches: the next round would re-arm (after asking for clients)
	const release = r.holdClients();
	r.advance(30_000);
	const round = r.c.tick();
	await new Promise((res) => setImmediate(res));
	r.c.updateSettings({ hosts: { fh: false } });
	release();
	await round;
	assert.equal(r.started.length, 1);
	r.c.stop();
});

test("turned off, its dying watcher still says codex=up: no channel opens", async () => {
	const r = setup("running", { agents: ["claude", "codex"], slowStop: true });
	await running(r);
	r.agents({ claude: "up", codex: "down" }); // channel closed by us: no backoff applies to a reopen
	r.channels[0].exit(143);
	const w = r.watchers[0];
	r.c.updateSettings({ hosts: { fh: false } });
	r.agents({ claude: "up", codex: "up" }, w); // before it has exited
	assert.equal(r.channels.length, 1, "no channel into an environment we let go of");
	w.exit(143);
	r.c.stop();
});

test("started with a host off: its remembered keys are dropped at once and it is never listed", async () => {
	const r = setup();
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({
		settings: { lsIntervalSeconds: 3600, hosts: { fh: false } },
		slots: { "c1-uuid": { slot: 0, host: "fh", env: "a", agent: "claude", id: "c1", name: "c1", state: "working", inactiveSince: null } },
	});
	assert.deepEqual(r.persisted().slots ?? {}, {}, "not shown offline");
	await r.c.tick();
	assert.deepEqual(r.started, []);
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.opened, [], "nothing to attach to");
	r.c.stop();
});
