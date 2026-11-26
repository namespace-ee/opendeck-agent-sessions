// End to end with two agents in one sandbox: built plugin ↔ fake OpenDeck, fake sbx running the fake claude
// and the fake codex (dev/fake/codex plays the app-server daemon behind `codex app-server proxy`).
// Run `npm run build` first (npm test does).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "dev.opendeck-agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-codex-"));
const agentsFile = join(tmp, "agents.json");
const threadsFile = join(tmp, "threads.json");
const log = join(tmp, "fake.log");
const home = join(tmp, "home");
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

const THREAD = "01a217fd-0000-7000-8000-000000000001";
const setThreads = (status: object | null) =>
	writeFileSync(threadsFile, JSON.stringify(status ? [{ id: THREAD, name: "Write about bridges", preview: "Write about bridges", createdAt: 2, updatedAt: 2, originator: "codex-tui", status }] : []));

/** Fake proxies started by this suite (other suites run the same fake with another threads file). */
function ourProxies(): number {
	let n = 0;
	for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
		try {
			const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8");
			if (cmd.includes("app-server\0proxy") && readFileSync(`/proc/${pid}/environ`, "utf8").includes(`DECK_FAKE_CODEX_THREADS=${threadsFile}`)) n++;
		} catch { /* gone or not ours */ }
	}
	return n;
}

let od: FakeOpenDeck;

before(async () => {
	writeFileSync(agentsFile, JSON.stringify([{ id: "aaaa1111", sessionId: "aaaa1111-uuid", name: "task a", startedAt: 1000, state: "working", kind: "background", status: "idle", cwd: "/x" }]));
	setThreads({ type: "active", activeFlags: [] });
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		DECK_SBX: join(fake, "sbx"),
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_CODEX_THREADS: threadsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: join(tmp, "deck-watch.fifo"),
	});
	await od.start();
	od.placeGrid(1, 4);
});

after(async () => {
	await od?.stop();
	for (const l of logLines()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("one sandbox, two agents: a Claude session and a Codex thread each get a key", async () => {
	await od.waitFor(() => od.label("k00") === "working" && od.label("k01") === "working", 10_000, "both sessions");
	assert.equal(od.label("k02"), "");
	assert.ok(logLines().some((l) => l === "codex app-server proxy"), "codex feed runs through the proxy");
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
	assert.match(launch, new RegExp(`^konsole \\d+ --separate -p tabtitle=local • Write about bridges • blocked -e \\S+/sbx exec -it local codex resume ${THREAD} --remote unix://$`));
});

test("a finished thread the daemon unloads stays on its key as done", async () => {
	setThreads({ type: "idle" });
	await od.waitFor(() => od.label("k01") === "done", 3000, "done");
	setThreads(null); // unloaded: status notLoaded + thread/closed
	await new Promise((r) => setTimeout(r, 1000));
	assert.equal(od.label("k01"), "done", "kept for X, like a finished Claude session");
	assert.equal(od.label("k00"), "working", "Claude key untouched");
});

test("killing the plugin (SIGKILL) also ends the Codex proxy", async () => {
	assert.ok(ourProxies() > 0, "proxy runs while the plugin runs");
	od.kill9();
	const end = Date.now() + 5000;
	while (ourProxies() > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	assert.equal(ourProxies(), 0, "proxy exited after the plugin died");
});
