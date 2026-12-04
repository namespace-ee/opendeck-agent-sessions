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
function setup(status = "running", opts: { agents?: string[]; heartbeatMs?: number; watcherRefreshMs?: number; slowStop?: boolean; hosts?: string[]; watcherDirFails?: boolean; quietFollow?: boolean; terminals?: string[]; windowsStay?: boolean; panelsStale?: (c: string[]) => void; agentIcon?: (id: string) => string | undefined; holdMs?: number; hostStop?: (env: string) => Promise<void> } = {}) {
	const terminalSet: string[] = [];
	const ids = opts.agents ?? ["claude"];
	let now = 1_000_000;
	type Status = "running" | "stopped" | "unknown";
	let sbStatus = status as Status;
	const statusOf = new Map<string, Status>(); // per host, over sbStatus
	let quiet = !!opts.quietFollow;
	const feeds = new Map<string, (envs: Array<{ name: string; status: Status }>) => void>(); // hosts being followed
	const started: string[] = []; // env of every watcher started
	const startedOn: string[] = []; // its host
	// Hold watcherDir() open, to change things while a watcher start waits for it.
	let dirGate: Promise<void> | undefined;
	const stopped: string[] = []; // "a" for a watcher, "a:codex" for a channel
	const watchers: FakeWatcher[] = [];
	const channels: FakeChannel[] = [];
	const opened: Array<{ title: string; argv: string[]; cwd?: string }> = [];
	/** Short commands run in an environment; `done` ends one (non-zero: it failed). */
	const execs: Array<{ env: string; argv: string[]; done: (code?: number) => void }> = [];
	/** Sessions a stream agent's channel was asked to stop: "env:agent:id". */
	const sessionStops: string[] = [];
	let persisted: Persisted = {};
	const mkHost = (hid: string): HostAdapter => ({
		id: hid,
		name: `Fake ${hid}`,
		...(hid === "local" && { local: true }),
		watch: (onChange) => {
			feeds.set(hid, onChange);
			if (!quiet) onChange([{ name: "a", status: statusOf.get(hid) ?? sbStatus }]);
			return () => feeds.delete(hid);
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
		exec: (env, argv) => new Promise<void>((res, rej) => void execs.push({ env, argv, done: (code = 0) => (code ? rej(new Error(`exited ${code}`)) : res()) })),
		...(opts.hostStop && { stop: opts.hostStop }),
		watcherDir: async (env) => {
			if (dirGate) await dirGate;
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
					return {
						stop: () => { stopped.push(`${env}:${id}`); if (!opts.slowStop) ch.exit(143); },
						stopSession: async (sid) => void sessionStops.push(`${env}:${id}:${sid}`),
					};
				},
				attachArgv: (sid) => [`${id}-attach`, sid],
				name: id.toUpperCase(),
				overviewArgv: () => [id, "agents"],
				stopArgv: () => [id, "app-server", "daemon", "stop"],
			}
			: { id, kind: "line", name: id.toUpperCase(), sessions: (raw) => raw as AgentSession[], attachArgv: (sid) => [`${id}-attach`, sid], overviewArgv: () => [id, "agents"], stopArgv: () => [id, "daemon", "stop", "--any"], stopSessionArgv: (sid) => [id, "stop", sid] };
	const openWins = new Set<string>(); // what the fake UI shows as open
	const focused: string[] = [];
	const closed: string[] = [];
	const images = new Map<string, string>();
	const keySettings = new Map<string, object>();
	const ui: UiAdapter = {
		id: "fui",
		open: async (title, argv, cwd) => { opened.push({ title, argv, ...(cwd !== undefined && { cwd }) }); const ref = `w:${opened.length}`; openWins.add(ref); return ref; },
		isOpen: (ref) => !!opts.windowsStay && !!ref && openWins.has(ref),
		refresh: async () => {},
		close: (ref) => { closed.push(ref); openWins.delete(ref); },
		focus: async (ref) => void focused.push(ref),
		setTitle: async () => {},
		setAttention: async () => {},
		windowTitle: (a, b, c) => `${a} • ${b} • ${c}`,
		...(opts.terminals && {
			terminalChoices: () => opts.terminals!.map((id) => ({ id, name: id.toUpperCase() })),
			setTerminal: async (id: string) => void terminalSet.push(id),
		}),
	};
	const deps: Deps = {
		now: () => now,
		setImage: (ctx, img) => void images.set(ctx, img),
		setKeySettings: (ctx, st) => void keySettings.set(ctx, st),
		persist: (p) => { persisted = p; },
		log: (m) => process.env.DECK_TEST_LOG && console.log("LOG", m),
		hosts: (opts.hosts ?? ["fh"]).map(mkHost),
		agents: ids.map(agent),
		watcherRefreshMs: opts.watcherRefreshMs,
		ui,
		panelsStale: opts.panelsStale,
		agentIcon: opts.agentIcon ?? (() => '<svg viewBox="0 0 24 24"><path fill="currentColor" d="M2 2h20v20z"/></svg>'),
		holdMs: opts.holdMs,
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
		c, started, startedOn, stopped, watchers, channels, opened, execs, sessionStops, say, agents, snap, terminalSet, focused, closed, keySettings, openWins,
		/** The texts drawn on a key. */
		texts: (ctx: string) => {
			const img = images.get(ctx);
			if (!img) return [];
			return [...Buffer.from(img.split(",")[1], "base64").toString().matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
		},
		/** The SVG drawn on a key. */
		svg: (ctx: string) => { const img = images.get(ctx); return img ? Buffer.from(img.split(",")[1], "base64").toString() : ""; },
		holdDir: () => { let open!: () => void; dirGate = new Promise<void>((res) => (open = res)); return () => { dirGate = undefined; open(); }; },
		followed: () => [...feeds.keys()],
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
		/** The host reports a new status, as `sbx events` would. */
		setStatus: (s: Status, hid?: string) => {
			if (hid) statusOf.set(hid, s);
			else { sbStatus = s; statusOf.clear(); }
			for (const [h, f] of feeds) if (!hid || h === hid) f([{ name: "a", status: s }]);
		},
		/** The host stays silent when followed, as `sbx events` before its snapshot. */
		setQuiet: (q: boolean) => { quiet = q; },
	};
}

/** A key visible, loaded, first round done, the watcher reporting every agent up. */
async function running(r: ReturnType<typeof setup>) {
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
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
	s.c.keyAppeared("k0", 0, 0);
	s.c.load({});
	await s.c.tick();
	assert.deepEqual(s.started, [], "never exec into a stopped sandbox");
	s.c.stop();
});

test("watched only while a key is visible: none yet, none started; the last one gone stops it all; back, watched again", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.load({});
	await r.c.tick();
	assert.deepEqual(r.started, [], "no key visible");
	assert.deepEqual(r.followed(), [], "nor its host followed");
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("k1", 0, 1);
	await r.c.tick();
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.started.length, 1);
	r.c.keyDisappeared("k1");
	assert.deepEqual(r.stopped, [], "a key still visible");
	r.c.keyDisappeared("k0");
	assert.deepEqual([...r.stopped].sort(), ["a", "a:codex"]);
	assert.deepEqual(r.followed(), [], "host no longer followed");
	r.advance(10 * MIN);
	await r.c.tick();
	assert.equal(r.started.length, 1, "nothing restarts without a key");
	r.c.keyAppeared("k0", 0, 0);
	await r.c.tick();
	assert.deepEqual(r.followed(), ["fh"]);
	assert.equal(r.started.length, 2);
	r.c.stop();
});

test("a key back: nothing starts on the status from before the host reports again", async () => {
	const r = setup("running", { quietFollow: true });
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
	r.setStatus("running");
	await r.c.tick();
	assert.equal(r.started.length, 1);
	r.c.keyDisappeared("k0");
	r.c.keyAppeared("k0", 0, 0); // followed again, nothing reported yet
	await r.c.tick();
	assert.equal(r.started.length, 1, "no exec on a status that may be stale");
	r.setStatus("running");
	await r.c.tick();
	assert.equal(r.started.length, 2, "reported running: watched");
	r.c.stop();
});

test("the host reporting the sandbox started starts its watcher at once; stopped, nothing is stopped or restarted", async () => {
	const r = setup("stopped");
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
	await r.c.tick();
	assert.deepEqual(r.started, []);
	r.setStatus("running");
	await r.c.tick(); // the round the change started
	assert.deepEqual(r.started, ["a"]);
	r.setStatus("stopped");
	await r.c.tick();
	assert.deepEqual(r.stopped, [], "its execs end with it");
	r.watchers[0].exit(255);
	r.advance(10_000);
	await r.c.tick();
	assert.equal(r.started.length, 1, "no exec into a stopped sandbox");
	r.c.stop();
});

test("a host change during a round runs one more round: a sandbox started meanwhile is watched at once", async () => {
	const r = setup("running", { hosts: ["fh", "gh"] });
	r.setStatus("stopped", "gh");
	const release = r.holdDir();
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
	const round = r.c.tick(); // waits in fh/a's watcher dir
	await new Promise((res) => setImmediate(res));
	r.setStatus("running", "gh");
	release();
	await round;
	assert.deepEqual([...r.startedOn].sort(), ["fh", "gh"]);
	r.c.stop();
});

test("the watcher runs env.sh by path from the host's watcher dir, told which agents and its refresh", async () => {
	const r = setup("running", { agents: ["claude", "codex"], watcherRefreshMs: 120_000 });
	await running(r);
	assert.deepEqual(r.watchers[0].argv, ["env", "DECK_AGENTS=claude codex", "DECK_REFRESH=120", "bash", "/w/fh/a/env.sh"]);
	r.c.stop();
});

test("no watcher dir (copy failed): no watcher, tried again after the backoff", async () => {
	const r = setup("running", { watcherDirFails: true });
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
	await r.c.tick();
	assert.deepEqual(r.started, []);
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
	await running(r); // next regular round is 30 s away
	r.watchers[0].exit(1);
	r.advance(6000); // fake clock past the 5 s backoff
	await new Promise((res) => setTimeout(res, 5600)); // the scheduled restart fires after ~5.2 s real time
	assert.equal(r.started.length, 2, "restarted without waiting for the next round");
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

test("a window's handle is kept until it is closed: a session that leaves its key and comes back finds its window", async () => {
	const r = setup("running", { windowsStay: true });
	r.c.keyAppeared("k0", 0, 0);
	await running(r);
	r.snap("working");
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	r.say({ t: "snap", agent: "claude", sessions: [] }); // gone from the agent: its key is freed
	assert.equal(r.persisted().slots?.["s1-uuid"], undefined);
	await r.c.tick();
	assert.deepEqual(r.persisted().windows, { "s1-uuid": "w:1" }, "still open: kept");
	r.snap("working"); // back
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.equal(r.opened.length, 1, "not opened again");
	assert.deepEqual(r.focused, ["w:1"]);
	r.openWins.delete("w:1"); // the user closed it
	await r.c.tick();
	assert.deepEqual(r.persisted().windows, {}, "forgotten once found closed");
	r.c.stop();
});

test("a press on an offline key attaches all the same: the host's wrapper starts a stopped sandbox", async () => {
	const r = setup();
	await running(r);
	r.snap("working");
	r.setStatus("stopped");
	r.watchers[0].exit(137); // the sandbox stopped: its key goes offline
	assert.equal(r.persisted().slots?.["s1-uuid"]?.state, "offline");
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.opened.map((o) => o.argv), [["host-exec", "a", "claude-attach", "s1"]]);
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

test("the last key gone reopens nothing, even if a channel exits before the watcher does", async () => {
	const r = setup("running", { agents: ["claude", "codex"], slowStop: true });
	await running(r);
	r.c.keyDisappeared("k0"); // both told to stop, both still exiting
	r.channels[0].exit(143); // the channel exits first, while the watcher is still there
	assert.equal(r.channels.length, 1, "not reopened");
	r.watchers[0].exit(143);
	r.c.stop();
});

test("an agent that isn't installed gets nothing; installed later, it is picked up by the same watcher", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({});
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

// ── hosts turned on and off in the settings panel ──

test("validateSettings: host toggles are booleans for known hosts; unknown ids dropped, other values rejected", () => {
	assert.deepEqual(validateSettings({ hosts: { sbx: false, local: true, remote: false } }, ["sbx", "local"]), { ok: { hosts: { sbx: false, local: true } }, rejected: [] });
	assert.deepEqual(validateSettings({ hosts: { sbx: "no" } }, ["sbx"]).rejected, ["hosts.sbx must be true or false"]);
	assert.deepEqual(validateSettings({ hosts: [true] }, ["sbx"]).rejected, ["hosts must map host ids to true/false"]);
	assert.deepEqual(validateSettings({ timeoutMinutes: 5 }, ["sbx"]), { ok: { timeoutMinutes: 5 }, rejected: [] });
});

test("validateSettings: out of range is rejected; saved settings (clamp) are brought into range instead", () => {
	assert.deepEqual(validateSettings({ longPressMs: 3000 }, []), { ok: {}, rejected: ["longPressMs must be 200–2500"] });
	assert.deepEqual(validateSettings({ longPressMs: 3000, timeoutMinutes: 0 }, [], [], true).ok, { longPressMs: 2500, timeoutMinutes: 1 });
	assert.deepEqual(validateSettings({ longPressMs: "x" }, [], [], true).ok, {}, "not a number: still rejected");
	const r = setup();
	r.c.load({ settings: { longPressMs: 3000 } }); // saved by an older version
	assert.equal(r.c.updateSettings({}).settings.longPressMs, 2500, "clamped at load, not reset to the default");
	r.c.stop();
});

test("validateSettings: terminal is automatic (\"\") or one the UI offers", () => {
	assert.deepEqual(validateSettings({ terminal: "iterm" }, [], ["ghostty", "iterm"]), { ok: { terminal: "iterm" }, rejected: [] });
	assert.deepEqual(validateSettings({ terminal: "" }, []), { ok: { terminal: "" }, rejected: [] });
	assert.deepEqual(validateSettings({ terminal: "konsole" }, [], ["ghostty"]).rejected, ["terminal must be one of: automatic, ghostty"]);
	assert.deepEqual(validateSettings({ terminal: 3 }, []).rejected, ["terminal must be one of: automatic"]);
});

test("terminal: the UI is told the saved one at load and a new one at once; an unknown saved one falls back to automatic", async () => {
	const r = setup("running", { terminals: ["ghostty", "iterm"] });
	r.c.load({ settings: { terminal: "iterm" } });
	assert.deepEqual(r.c.terminalChoices(), [{ id: "ghostty", name: "GHOSTTY" }, { id: "iterm", name: "ITERM" }]);
	assert.equal(r.c.getSettings().terminal, "iterm");
	assert.deepEqual(r.terminalSet, ["iterm"]);
	r.c.updateSettings({ terminal: "ghostty" });
	r.c.updateSettings({ timeoutMinutes: 5 }); // no terminal change: not told again
	assert.deepEqual(r.terminalSet, ["iterm", "ghostty"]);
	assert.equal(r.persisted().settings?.terminal, "ghostty");
	r.c.stop();

	const s = setup("running", { terminals: ["ghostty"] });
	s.c.load({ settings: { terminal: "gone" } });
	assert.equal(s.c.getSettings().terminal, "");
	assert.deepEqual(s.terminalSet, [""]);
	s.c.stop();
});

test("no terminal choice (Linux UI): none offered, nothing to tell", () => {
	const r = setup("running");
	r.c.load({});
	assert.deepEqual(r.c.terminalChoices(), []);
	assert.deepEqual(r.c.updateSettings({ terminal: "iterm" }).error, "terminal must be one of: automatic");
	r.c.stop();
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
	assert.deepEqual(r.followed(), [], "its host no longer followed");
	r.advance(10 * MIN);
	await r.c.tick();
	assert.equal(r.started.length, 1, "no restart, no new watcher while off");
	r.c.updateSettings({ hosts: { fh: true } });
	await r.c.tick();
	assert.equal(r.started.length, 2, "watched again");
	r.c.stop();
});

test("turned off, the last key gone, gone and back, or the host lost track, while a watcher start waits for its dir: no watcher starts", async () => {
	for (const change of ["host off", "no key", "key gone and back", "unknown"]) {
		const r = setup();
		const release = r.holdDir();
		r.c.keyAppeared("k0", 0, 0);
		r.c.load({});
		const round = r.c.tick();
		await new Promise((res) => setImmediate(res));
		if (change === "host off") r.c.updateSettings({ hosts: { fh: false } });
		else if (change === "unknown") r.setStatus("unknown");
		else r.c.keyDisappeared("k0");
		if (change === "key gone and back") {
			r.setQuiet(true);
			r.c.keyAppeared("k0", 0, 0);
		}
		release();
		await round;
		assert.deepEqual(r.started, [], change);
		r.c.stop();
	}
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

test("started with a host off: its remembered keys are dropped at once and it is never followed", async () => {
	const r = setup();
	r.c.keyAppeared("k0", 0, 0);
	r.c.load({
		settings: { hosts: { fh: false } },
		slots: { "c1-uuid": { slot: 0, host: "fh", env: "a", agent: "claude", id: "c1", name: "c1", state: "working", inactiveSince: null } },
	});
	assert.deepEqual(r.persisted().slots ?? {}, {}, "not shown offline");
	assert.deepEqual(r.followed(), []);
	await r.c.tick();
	assert.deepEqual(r.started, []);
	r.c.keyDown("k0");
	r.c.keyUp("k0");
	await new Promise((res) => setImmediate(res));
	assert.deepEqual(r.opened, [], "nothing to attach to");
	r.c.stop();
});

// ── overview keys ─────────────────────────────────────────────────────

const flush = () => new Promise((res) => setImmediate(res));
const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
const target = (o: object = {}) => ({ host: "fh", env: "a", agent: "claude", count: false, folder: "", icon: "", ...o });
const BLUE = 'color="#1f6feb"', GREY = 'color="#8b949e"';
const press = async (r: ReturnType<typeof setup>, ctx: string, holdMs = 0) => {
	r.c.keyDown(ctx);
	if (holdMs) await wait(holdMs);
	r.c.keyUp(ctx);
	await flush();
};

test("overview key: watches only its target; health from the watcher: online blue, gone grey; no session states mirrored", async () => {
	const r = setup("running", { agents: ["claude", "codex"], hosts: ["fh", "gh"] });
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await r.c.tick();
	assert.deepEqual(r.followed(), ["fh"], "its host only");
	assert.deepEqual(r.startedOn, ["fh"], "its environment's watcher only");
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"], "where on top, the agent below; no bubble");
	assert.ok(r.svg("o1").includes(GREY), "offline until the watcher says otherwise");
	r.say({ t: "agents", states: { claude: "up", codex: "up" }, health: { claude: "online", codex: "online" } });
	assert.equal(r.channels.length, 0, "Codex isn't its agent: no channel");
	assert.ok(r.svg("o1").includes(BLUE), "online: blue");
	assert.ok(r.svg("o1").includes('fill="#000000"'), "black background");
	r.say({ t: "snap", agent: "claude", sessions: [session("s1", "blocked")] });
	assert.ok(r.svg("o1").includes('fill="#000000"'), "a blocked session doesn't colour it");
	r.say({ t: "agents", states: { claude: "up", codex: "up" }, health: { claude: "offline", codex: "online" } });
	assert.ok(r.svg("o1").includes(GREY), "harness gone: grey");

	r.c.keyDisappeared("o1");
	assert.ok(r.stopped.includes("a"), "no key visible: watcher stopped");
	assert.deepEqual(r.followed(), [], "host let go of");
	r.c.stop();
});

test("the watcher checks logins only for agents an overview key shows there, once each", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	await running(r);
	assert.deepEqual(r.watchers[0].stdin, [], "session keys alone: no login checks");
	r.c.keyAppeared("o1", 3, 0, "overview", target({ agent: "codex" }));
	r.c.keyAppeared("o2", 3, 0, "overview", target({ agent: "codex", count: true }));
	assert.deepEqual(r.watchers[0].stdin, ["health codex\n"]);
	r.watchers[0].exit(137);
	r.advance(MIN);
	await r.c.tick();
	assert.deepEqual(r.watchers.at(-1)!.stdin, ["health codex\n"], "a new watcher is told again");
	r.c.stop();
});

test("overview key: crashed = red, problem = yellow; a stopped sandbox is offline and never woken", async () => {
	const r = setup("running");
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await r.c.tick();
	r.say({ t: "agents", states: { claude: "up" }, health: { claude: "crashed" } });
	assert.ok(r.svg("o1").includes('rx="16" fill="#da3633"'), "crashed: red");
	r.say({ t: "agents", states: { claude: "up" }, health: { claude: "problem" } });
	assert.ok(r.svg("o1").includes('rx="16" fill="#d29922"'), "problem (not logged in): yellow");

	r.setStatus("stopped");
	r.watchers[0].exit(137);
	await r.c.tick();
	assert.equal(r.started.length, 1, "no watcher started in a stopped sandbox");
	assert.ok(r.svg("o1").includes(GREY), "offline");
	await press(r, "o1");
	assert.deepEqual(r.opened.map((o) => o.argv), [["host-exec", "a", "claude", "agents"]], "a press still opens it (the wrapper starts the sandbox)");
	r.c.stop();
});

test("overview key: the count, if asked for, only while online", async () => {
	const r = setup("running");
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target({ count: true }));
	await r.c.tick();
	r.say({ t: "agents", states: { claude: "up" }, health: { claude: "online" } });
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"], "no bubble before the first report");
	r.say({ t: "snap", agent: "claude", sessions: [session("s1", "done"), session("s2", "blocked")] });
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE", "2"]);
	r.say({ t: "agents", states: { claude: "up" }, health: { claude: "offline" } });
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"], "offline: no bubble");
	r.c.stop();
});

test("overview key: a custom icon replaces the agent's; else the agent's own", async () => {
	const r = setup("running", { agentIcon: () => '<svg viewBox="0 0 24 24"><path d="M1 1" id="agent-own"/></svg>' });
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	assert.ok(r.svg("o1").includes("agent-own"));
	r.c.setOverview("o1", { icon: '<svg viewBox="0 0 10 10"><circle r="3" id="mine"/></svg>' });
	assert.ok(r.svg("o1").includes("mine") && !r.svg("o1").includes("agent-own"));
	const bad = r.c.setOverview("o1", { icon: "x".repeat(10) })!;
	assert.match(bad.error!, /icon must be an SVG/);
	assert.match(r.c.setOverview("o1", { icon: '<svg viewBox="0 0 9 9"><path/>' })!.error!, /icon must be an SVG/, "what can't be drawn isn't kept");
	assert.match(r.c.setOverview("o1", { icon: `<svg>${"x".repeat(33 * 1024)}</svg>` })!.error!, /32 KB/);
	r.c.setOverview("o1", { icon: "" });
	assert.ok(r.svg("o1").includes("agent-own"), "reset to the agent's");
	r.c.stop();
});

test("overview key presses: short opens, then focuses; long (on release) replaces the window; kept in the shared window map", async () => {
	const r = setup("running", { windowsStay: true, holdMs: 2000 });
	r.c.load({ settings: { longPressMs: 200 } });
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await press(r, "o1");
	assert.deepEqual(r.opened, [{ title: "[a] • CLAUDE • agents", argv: ["host-exec", "a", "claude", "agents"] }]);
	assert.deepEqual(r.persisted().windows, { "overview:fh/a/claude": "w:1" }, "the window is the target's, saved with the others");

	await press(r, "o1");
	assert.equal(r.opened.length, 1, "open: not opened again");
	assert.deepEqual(r.focused, ["w:1"]);

	r.c.keyDown("o1");
	await wait(260);
	assert.deepEqual(r.closed, [], "a long press acts on release (the hold may become a stop)");
	r.c.keyUp("o1");
	await flush();
	assert.deepEqual(r.closed, ["w:1"], "long press closes it");
	assert.equal(r.opened.length, 2, "and opens a fresh one");
	assert.deepEqual(r.persisted().windows, { "overview:fh/a/claude": "w:2" });
	r.c.stop();
});

test("overview key: two keys with the same target share one window; its handle outlives a restart; a closed one is forgotten", async () => {
	const r = setup("running", { windowsStay: true });
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	r.c.keyAppeared("o2", 3, 0, "overview", target());
	await press(r, "o1");
	await press(r, "o2");
	assert.equal(r.opened.length, 1);
	assert.deepEqual(r.focused, ["w:1"]);
	r.openWins.delete("w:1"); // the user closed it
	await r.c.tick();
	assert.deepEqual(r.persisted().windows, {}, "forgotten after the UI's refresh");
	r.c.stop();

	const s = setup("running", { windowsStay: true });
	s.openWins.add("w:7"); // still open from before the restart
	s.c.load({ windows: { "overview:fh/a/claude": "w:7" } });
	s.c.keyAppeared("o1", 3, 0, "overview", target());
	await s.c.tick();
	await press(s, "o1");
	assert.deepEqual(s.opened, [], "refocused, not reopened");
	assert.deepEqual(s.focused, ["w:7"]);
	s.c.stop();
});

test("overview key held: a sandbox host stops the sandbox ('stopping…' meanwhile); nothing opens on release", async () => {
	let finish!: () => void;
	const stops: string[] = [];
	const r = setup("running", { windowsStay: true, holdMs: 150, hostStop: (env) => { stops.push(env); return new Promise<void>((res) => (finish = res)); } });
	r.c.load({ settings: { longPressMs: 100 } });
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await press(r, "o1");
	r.c.keyDown("o1");
	await wait(200);
	assert.deepEqual(stops, ["a"], "sbx stop a");
	assert.deepEqual(r.closed, ["w:1"], "its window closed first");
	assert.deepEqual(r.texts("o1"), ["[a]", "stopping…"]);
	r.c.keyUp("o1");
	await flush();
	assert.equal(r.opened.length, 1, "release after a stop opens nothing");
	await press(r, "o1");
	assert.equal(r.opened.length, 1, "nor does a tap while it is stopping");
	finish();
	await flush();
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"]);
	r.c.stop();
});

test("overview key held on a host that can't stop its environment: only the agent's harness is stopped", async () => {
	const r = setup("running", { holdMs: 100 });
	r.c.load({ settings: { longPressMs: 50 } });
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await r.c.tick();
	r.c.keyDown("o1");
	await wait(150);
	assert.deepEqual(r.execs.map((x) => [x.env, ...x.argv]), [["a", "claude", "daemon", "stop", "--any"]]);
	assert.deepEqual(r.texts("o1"), ["[a]", "stopping…"]);
	r.execs[0].done();
	await flush();
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"]);
	r.c.keyUp("o1");
	await flush();
	assert.deepEqual(r.opened, []);
	r.c.stop();
});

test("a session key next to an overview key watches every agent again; removed, back to the key's target only", async () => {
	const r = setup("running", { agents: ["claude", "codex"] });
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await r.c.tick();
	r.agents({ claude: "up", codex: "up" });
	assert.equal(r.channels.length, 0);
	r.c.keyAppeared("k0", 0, 0);
	await r.c.tick();
	assert.equal(r.channels.length, 1, "session keys show every agent");
	r.c.keyDisappeared("k0");
	assert.ok(r.stopped.includes("a:codex"), "Codex no longer wanted");
	assert.ok(!r.stopped.includes("a"), "the overview key's environment stays watched");
	r.c.stop();
});

test("an overview key pressed while a session key is held: no chord, both act", async () => {
	const r = setup("running");
	r.c.load({ settings: { longPressMs: 200 } });
	r.c.keyAppeared("k0", 0, 0);
	r.c.keyAppeared("o1", 3, 0, "overview", target());
	await r.c.tick();
	r.agents({ claude: "up" });
	r.snap("working");
	r.c.keyDown("k0");
	r.c.keyDown("o1");
	r.c.keyUp("o1");
	r.c.keyUp("k0");
	await flush();
	assert.deepEqual(r.opened.map((o) => o.argv[2]), ["claude", "claude-attach"], "the overview, then the session");
	r.c.stop();
});

test("overview settings from the panel: validated, stored with the key, applied at once", async () => {
	const r = setup("running", { hosts: ["local", "fh"] });
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", {});
	assert.deepEqual(r.texts("o1"), ["set up", "in settings"]);
	await press(r, "o1");
	assert.deepEqual(r.opened, [], "not set up: a press does nothing");
	await r.c.tick();
	assert.deepEqual(r.followed(), [], "nor is anything watched");

	const bad = r.c.setOverview("o1", { host: "nope", agent: "gpt", env: "a b", folder: "relative", count: "yes" })!;
	assert.match(bad.error!, /host must be/);
	assert.match(bad.error!, /agent must be/);
	assert.match(bad.error!, /environment/);
	assert.match(bad.error!, /folder/);
	assert.match(bad.error!, /count/);
	assert.equal(r.keySettings.size, 0, "nothing valid, nothing stored");

	const ok = r.c.setOverview("o1", { host: "local", env: "a", agent: "claude", folder: "/proj" })!;
	assert.equal(ok.error, undefined);
	assert.deepEqual(r.keySettings.get("o1"), { host: "local", env: "a", agent: "claude", count: false, folder: "/proj", icon: "" });
	await press(r, "o1");
	assert.deepEqual(r.opened.at(-1), { title: "[a] • CLAUDE • agents", argv: ["host-exec", "a", "claude", "agents"], cwd: "/proj" }, "opens in the key's folder");

	r.c.setOverview("o1", { host: "fh" });
	assert.equal(r.c.getOverview("o1")!.folder, "", "a folder is for this computer only");
	await r.c.tick();
	assert.deepEqual(r.followed(), ["fh"], "its new host followed at once");
	r.c.stop();
});

test("overview panel open: enabled hosts are followed for its list, and it is told when the list changes; closed, let go", async () => {
	const stale: string[][] = [];
	const r = setup("running", { hosts: ["fh", "gh"], panelsStale: (c) => void stale.push(c) });
	r.c.load({ settings: { hosts: { gh: false } } });
	r.c.keyAppeared("o1", 3, 0, "overview", {});
	r.c.keyPanel("o1", true);
	assert.deepEqual(r.followed(), ["fh"], "turned-off hosts stay off");
	await r.c.tick();
	assert.deepEqual(r.started, [], "listing watches nothing");
	assert.deepEqual(r.c.envChoices().envs, [{ host: "fh", env: "a", label: "[a]", status: "running" }]);
	assert.deepEqual(stale, [["o1"]], "the panel heard about the list");
	r.setStatus("stopped");
	assert.equal(stale.length, 2);
	r.c.keyPanel("o1", false);
	assert.deepEqual(r.followed(), []);
	r.c.stop();
});

test("a host turned off: its overview key goes offline and stops watching; a press still opens", async () => {
	const r = setup("running");
	r.c.load({});
	r.c.keyAppeared("o1", 3, 0, "overview", target({ count: true }));
	await r.c.tick();
	r.say({ t: "agents", states: { claude: "up" }, health: { claude: "online" } });
	r.snap("working");
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE", "1"]);
	r.c.updateSettings({ hosts: { fh: false } });
	assert.deepEqual(r.texts("o1"), ["[a]", "CLAUDE"]);
	assert.ok(r.svg("o1").includes(GREY));
	assert.deepEqual(r.followed(), []);
	await press(r, "o1");
	assert.equal(r.opened.length, 1);
	r.c.stop();
});

// ── session key held: off its key ─────────────────────────────────────

const slotOf = (r: ReturnType<typeof setup>, id: string) => r.persisted().slots?.[`${id}-uuid`];

test("session key: a long press acts on release; held: off its key, window closed, a running session stopped (kept), off while still live; stopped then resumed, back on a key", async () => {
	const r = setup("running", { windowsStay: true, holdMs: 400 });
	r.c.keyAppeared("k0", 0, 0);
	await running(r);
	r.c.updateSettings({ longPressMs: 200 });
	r.snap("working");
	await press(r, "k0");
	r.c.keyDown("k0");
	await wait(300);
	assert.deepEqual(r.closed, [], "a long press acts on release (the hold may still follow)");
	r.c.keyUp("k0");
	await flush();
	assert.deepEqual(r.closed, ["w:1"], "long press: a fresh window");
	assert.equal(r.opened.length, 2);

	r.c.keyDown("k0");
	await wait(450);
	assert.deepEqual(r.closed, ["w:1", "w:2"], "its window closed");
	assert.equal(slotOf(r, "s1")?.slot, null, "off its key");
	assert.equal(slotOf(r, "s1")?.dismissed, true);
	assert.deepEqual(r.persisted().windows, {});
	assert.deepEqual(r.execs.map((x) => [x.env, ...x.argv]), [["a", "claude", "stop", "s1"]], "stopped, not removed");
	r.c.keyUp("k0");
	await flush();
	assert.equal(r.opened.length, 2, "release after a hold opens nothing");
	r.execs[0].done();
	await flush();

	r.snap("working"); // the stop hasn't shown yet
	assert.equal(slotOf(r, "s1")?.slot, null, "still live: doesn't come back");
	r.snap("stopped");
	assert.equal(slotOf(r, "s1")?.dismissed, undefined, "seen stopped: an ordinary released session");
	r.snap("working"); // attached again and running
	assert.equal(slotOf(r, "s1")?.slot, 0, "live again: back on a key");
	r.c.stop();
});

test("session key held: a stream agent's session is stopped through its channel", async () => {
	const r = setup("running", { agents: ["codex"], holdMs: 100 });
	await running(r);
	r.snap("blocked", "x1", "codex");
	r.c.keyDown("k0");
	await wait(150);
	assert.deepEqual(r.sessionStops, ["a:codex:x1"]);
	assert.deepEqual(r.execs, [], "no command in the environment");
	assert.equal(slotOf(r, "x1")?.slot, null);
	r.c.keyUp("k0");
	r.c.stop();
});

test("session key held on a session that doesn't run (done, offline): only off its key; nothing stopped, no sandbox woken", async () => {
	const r = setup("running", { holdMs: 100 });
	await running(r);
	r.snap("working");
	r.snap("done");
	r.c.keyDown("k0");
	await wait(150);
	r.c.keyUp("k0");
	assert.equal(slotOf(r, "s1")?.slot, null, "done: off its key");
	r.snap("working", "s2"); // s1 gone from the list, a new one takes the key
	assert.equal(slotOf(r, "s2")?.slot, 0);
	r.setStatus("stopped");
	r.watchers[0].exit(137);
	assert.equal(slotOf(r, "s2")?.state, "offline");
	const spawned = r.started.length;
	r.c.keyDown("k0");
	await wait(150);
	r.c.keyUp("k0");
	await flush();
	assert.equal(slotOf(r, "s2")?.slot, null, "offline: off its key");
	assert.deepEqual(r.execs, [], "nothing run");
	assert.equal(r.started.length, spawned, "nothing spawned: the sandbox isn't woken");
	assert.deepEqual(r.opened, [], "no window (its wrapper would start the sandbox)");
	r.setStatus("running"); // brought back (the overview key wakes it) and running
	r.advance(6000); // past the watcher's restart backoff
	await r.c.tick();
	assert.equal(r.watchers.length, 2, "watched again");
	r.agents({ claude: "up" });
	r.snap("working", "s2");
	assert.equal(slotOf(r, "s2")?.slot, 0, "running again: back on a key");
	r.c.stop();
});

test("session key held: a stop that fails puts the session back on a key", async () => {
	const r = setup("running", { holdMs: 100 });
	await running(r);
	r.snap("blocked");
	r.c.keyDown("k0");
	await wait(150);
	r.c.keyUp("k0");
	assert.equal(slotOf(r, "s1")?.slot, null);
	r.execs[0].done(1); // claude stop failed
	await flush();
	assert.equal(slotOf(r, "s1")?.slot, 0, "put back");
	assert.equal(slotOf(r, "s1")?.dismissed, undefined);
	r.c.stop();
});

test("two session keys held past the hold time: they swap, and neither is taken off", async () => {
	const r = setup("running", { holdMs: 300 });
	r.c.keyAppeared("k1", 0, 1);
	await running(r);
	r.c.updateSettings({ longPressMs: 200 });
	r.say({ t: "snap", agent: "claude", sessions: [session("s1", "working"), session("s2", "working")] });
	r.c.keyDown("k0");
	r.c.keyDown("k1");
	await wait(400);
	r.c.keyUp("k0");
	r.c.keyUp("k1");
	await flush();
	assert.deepEqual([slotOf(r, "s1")?.slot, slotOf(r, "s2")?.slot], [1, 0], "swapped");
	assert.deepEqual(r.execs, [], "nothing stopped");
	assert.deepEqual(r.opened, [], "no window");
	r.c.stop();
});
