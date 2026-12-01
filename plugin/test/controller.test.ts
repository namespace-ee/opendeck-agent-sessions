// Controller rules with fake host/agent/UI adapters and a fake clock (spec: "Sandbox lifetime", heartbeat;
// architecture: one environment watcher per environment, a channel per stream agent while it is up).
import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import { Controller, timeoutMs, validateSettings, type Deps, type Persisted } from "../src/controller.ts";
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
function setup(status = "running", opts: { agents?: string[]; heartbeatMs?: number; watcherRefreshMs?: number; slowStop?: boolean; hosts?: string[]; watcherDirFails?: boolean; quietFollow?: boolean; terminals?: string[] } = {}) {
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
	const opened: Array<{ title: string; argv: string[] }> = [];
	let persisted: Persisted = {};
	const mkHost = (hid: string): HostAdapter => ({
		id: hid,
		name: `Fake ${hid}`,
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
		...(opts.terminals && {
			terminalChoices: () => opts.terminals!.map((id) => ({ id, name: id.toUpperCase() })),
			setTerminal: async (id: string) => void terminalSet.push(id),
		}),
	};
	const deps: Deps = {
		now: () => now,
		setImage: () => {},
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
		c, started, startedOn, stopped, watchers, channels, opened, say, agents, snap, terminalSet,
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

test("X: 0 minutes is never (unlimited), up to a week otherwise", () => {
	assert.equal(timeoutMs(0), Infinity);
	assert.equal(timeoutMs(30), 30 * 60_000);
	assert.deepEqual(validateSettings({ timeoutMinutes: 0 }, []), { ok: { timeoutMinutes: 0 }, rejected: [] });
	assert.deepEqual(validateSettings({ timeoutMinutes: 10080 }, []), { ok: { timeoutMinutes: 10080 }, rejected: [] });
	assert.deepEqual(validateSettings({ timeoutMinutes: 10081 }, []).rejected, ["timeoutMinutes must be 0–10080"]);
	assert.deepEqual(validateSettings({ timeoutMinutes: -1 }, []).rejected, ["timeoutMinutes must be 0–10080"]);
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
