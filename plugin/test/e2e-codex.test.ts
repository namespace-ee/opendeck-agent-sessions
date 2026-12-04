// End to end with two agents in one sandbox: built plugin ↔ fake OpenDeck, fake sbx running the fake claude
// and the fake codex (dev/fake/codex, dev/fake/codex-daemon). Run `npm run build` first (npm test does).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck, countProcs } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "ee.namespace.agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-codex-"));
const agentsFile = join(tmp, "agents.json");
const threadsFile = join(tmp, "threads.json");
const log = join(tmp, "fake.log");
const home = join(tmp, "home");
mkdirSync(home); // a sandbox has its $HOME: the watcher is copied in under it
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

const THREAD = "01a217fd-0000-7000-8000-000000000001";
const setThreads = (status: object | null, extra: object = {}) =>
	writeFileSync(threadsFile, JSON.stringify(status ? [{ id: THREAD, name: "Write about bridges", preview: "Write about bridges", createdAt: 2, updatedAt: 2, originator: "codex-tui", status, ...extra }] : []));

/** Fake proxies started by this suite (other suites run the same fake with another threads file). */
function ourProxies(): number {
	return countProcs(["app-server", "proxy"], `DECK_FAKE_CODEX_THREADS=${threadsFile}`);
}

let od: FakeOpenDeck;
let daemon: ChildProcess | undefined;

async function daemonUp(): Promise<void> {
	daemon = spawn(join(fake, "codex-daemon"), [], { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "inherit"] });
	await once(daemon.stdout!, "data");
}
function daemonKill(): void {
	daemon?.kill("SIGKILL");
	daemon = undefined;
}
const count = (line: string) => logLines().filter((l) => l === line).length;

before(async () => {
	writeFileSync(agentsFile, JSON.stringify([{ id: "aaaa1111", sessionId: "aaaa1111-uuid", name: "task a", startedAt: 1000, state: "working", kind: "background", status: "idle", cwd: "/x" }]));
	setThreads({ type: "active", activeFlags: [] });
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		DECK_SBX: join(fake, "sbx"),
		DECK_UI: "plasma6", // the Konsole UI with fakes, on every platform
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_CODEX_THREADS: threadsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: join(tmp, "claude-watch.fifo"),
		DECK_POLL: "0.1",
		DECK_CODEX_PING_MS: "300",
	}, { settings: { hosts: { local: false } } }); // sandbox sessions only
	await od.start();
	od.placeGrid(1, 4);
});

after(async () => {
	daemonKill();
	await od?.stop();
	for (const l of logLines()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("no Codex daemon yet: the watcher reports Codex down and the deck starts nothing for it", async () => {
	await od.waitFor(() => od.label("k00") === "working", 10_000, "Claude session");
	await od.waitFor(() => od.stderr.includes("agents claude=up, codex=down"), 5000, "agent states logged");
	await new Promise((r) => setTimeout(r, 500));
	assert.equal(od.label("k01"), "", "no Codex key");
	assert.equal(logLines().filter((l) => l.startsWith("codex ")).length, 0, "no codex process at all: no daemon start, no probe, no proxy");
});

test("a Codex session starts the daemon: the watcher reports it up, a channel opens, its thread gets a key", async () => {
	await daemonUp();
	await od.waitFor(() => od.label("k01") === "working", 5000, "Codex thread");
	assert.equal(od.label("k02"), "");
	assert.equal(count("codex app-server daemon version"), 1);
	assert.equal(count("codex app-server proxy"), 1, "one channel");
	assert.equal(count("codex app-server daemon start"), 0);
});

test("a Codex approval shows as blocked within a second", async () => {
	const t0 = Date.now();
	setThreads({ type: "active", activeFlags: ["waitingOnApproval"] });
	await od.waitFor(() => od.label("k01") === "blocked", 3000, "blocked");
	assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
});

test("short press on the Codex key opens codex resume through sbx in Konsole", async () => {
	od.keyDown("k01");
	od.keyUp("k01");
	await od.waitFor(() => logLines().some((l) => l.startsWith("konsole ")), 5000, "konsole launch");
	const launch = logLines().find((l) => l.startsWith("konsole "))!;
	assert.match(launch, new RegExp(`^konsole \\d+ --separate --workdir \\S+/home -p tabtitle=local • Write about bridges • blocked -e \\S+/sbx exec -it local codex resume ${THREAD} --remote unix://$`));
});

test("a finished thread the daemon unloads stays on its key as done", async () => {
	setThreads({ type: "idle" });
	await od.waitFor(() => od.label("k01") === "done", 3000, "done");
	setThreads(null); // unloaded: status notLoaded + thread/closed
	await new Promise((r) => setTimeout(r, 1000));
	assert.equal(od.label("k01"), "done", "kept for X, like a finished Claude session");
	assert.equal(od.label("k00"), "working", "Claude key untouched");
});

test("daemon killed: the next ping ends the channel, the key goes offline, the watcher finds the socket dead (no retry loop), and a new daemon reopens it", async () => {
	const downs = () => od.stderr.split("agents claude=up, codex=down").length;
	const before = downs();
	daemonKill();
	await od.waitFor(() => od.label("k01") === "offline", 5000, "Codex key offline");
	await od.waitFor(() => downs() > before, 5000, "watcher probed again: down");
	assert.equal(count("codex app-server daemon version"), 2, "one probe at the start, one after the channel ended");
	const proxies = count("codex app-server proxy");
	await new Promise((r) => setTimeout(r, 1500));
	assert.equal(count("codex app-server proxy"), proxies, "no proxy started against a dead socket");
	assert.equal(od.label("k00"), "working", "Claude key untouched");
	setThreads({ type: "active", activeFlags: [] });
	await daemonUp();
	await od.waitFor(() => od.label("k01") === "working", 5000, "Codex key back on the same key");
	assert.equal(count("codex app-server daemon start"), 0, "the deck never started a daemon");
});

test("the Codex key held 3 s with no turn listed in progress: nothing is interrupted, and the session is put back on its key", async () => {
	setThreads({ type: "active", activeFlags: [] }, { fakeNoTurn: true });
	const putBack = () => od.stderr.split("stop failed, put back: no turn in progress").length - 1;
	od.keyDown("k01");
	await od.waitFor(() => putBack() === 1, 5000, "stop failed, put back");
	od.keyUp("k01");
	await od.waitFor(() => od.label("k01") === "working", 3000, "back on k01");
	assert.equal(logLines().filter((l) => l.startsWith("codex rpc turn/interrupt")).length, 0, "nothing interrupted");
	setThreads({ type: "active", activeFlags: [] });
});

test("the Codex key held 3 s: its turn in progress is interrupted (the thread stays, done), its key empties", async () => {
	od.keyDown("k01");
	await od.waitFor(() => count(`codex rpc turn/interrupt ${THREAD} turn-${THREAD}`) === 1, 5000, "turn interrupted");
	od.keyUp("k01");
	await od.waitFor(() => od.label("k01") === "", 3000, "k01 empty");
	assert.equal((JSON.parse(readFileSync(threadsFile, "utf8")) as Array<{ status: { type: string } }>)[0].status.type, "idle", "kept, idle");
	assert.equal(od.label("k00"), "working", "Claude key untouched");
});

test("killing the plugin (SIGKILL) also ends the Codex proxy", async () => {
	assert.ok(ourProxies() > 0, "proxy runs while the plugin runs");
	od.kill9();
	const end = Date.now() + 5000;
	while (ourProxies() > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	assert.equal(ourProxies(), 0, "proxy exited after the plugin died");
});
