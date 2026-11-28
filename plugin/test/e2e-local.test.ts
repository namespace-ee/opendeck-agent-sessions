// End to end with the local host: built plugin ↔ fake OpenDeck, no working sbx, the fake claude on this computer;
// sbx turned off and on in the settings panel.
// Run `npm run build` first (npm test does).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "dev.opendeck-agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-local-"));
const agentsFile = join(tmp, "agents.json");
const log = join(tmp, "fake.log");
const fifo = join(tmp, "claude-watch.fifo");
const noSbx = join(tmp, "sbx");
const sbxLog = join(tmp, "sbx.log"); // one line per sbx call
const proj = join(tmp, "proj"); // the session's directory: attach windows start there
mkdirSync(proj);
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const row = (id: string, state: string) => ({ id, sessionId: `${id}-uuid`, name: `task ${id}`, startedAt: 1000, state, kind: "background", status: "idle", cwd: proj });
function setAgents(rows: object[]): void {
	writeFileSync(agentsFile, JSON.stringify(rows));
	if (existsSync(fifo)) {
		const fd = openSync(fifo, "w");
		writeFileSync(fd, "\n");
		closeSync(fd);
	}
}

let od: FakeOpenDeck;

before(async () => {
	writeFileSync(noSbx, `#!/bin/sh\necho "$*" >> ${sbxLog}\necho 'sbx: no daemon' >&2\nexit 1\n`, { mode: 0o755 });
	setAgents([row("aaaa1111", "working")]);
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: join(tmp, "home"), // no real ~/.claude, ~/.codex or ~/.local/bin/claude
		PATH: `${fake}:${process.env.PATH}`, // the fake claude (and codex: no daemon, so down) on this computer
		DECK_SBX: noSbx,
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: fifo,
		DECK_DEBOUNCE: "0.05",
	});
	await od.start();
	od.placeGrid(1, 3);
});

after(async () => {
	await od?.stop();
	for (const l of logLines()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("without sbx, this computer's sessions get keys; the sbx failure is logged once", async () => {
	await od.waitFor(() => od.label("k00") === "working", 10_000, "local session");
	assert.ok(od.stderr.includes("local/local: agents claude=up, codex=down"));
	await new Promise((r) => setTimeout(r, 500));
	await od.waitFor(() => od.stderr.includes("sbx ls failed"), 5000, "sbx failure logged");
	setAgents([row("aaaa1111", "blocked")]);
	await od.waitFor(() => od.label("k00") === "blocked", 3000, "nudged update");
	assert.equal(od.stderr.split("sbx ls failed").length - 1, 1, "logged once, not every round");
});

test("short press attaches through this computer's PATH, without sbx", async () => {
	od.keyDown("k00");
	od.keyUp("k00");
	await od.waitFor(() => logLines().some((l) => l.startsWith("konsole ")), 5000, "konsole launch");
	const launch = logLines().find((l) => l.startsWith("konsole "))!;
	assert.match(launch, /^konsole \d+ --separate --workdir \S+ -p tabtitle=local • task aaaa1111 • blocked -e env PATH=\S*\.local\/bin\S* claude attach aaaa1111$/);
	assert.ok(!launch.includes("sbx"));
	assert.ok(launch.includes(` --workdir ${proj} `), "starts in the session's directory");
});

test("sbx turned off in the settings panel: not called any more, local keys stay; turned on: listed again", async () => {
	const toPI = () => od.sent.filter((m) => m.event === "sendToPropertyInspector");
	const n = toPI().length;
	od.send({ event: "sendToPlugin", action: od.actionUUID, context: "k00", payload: { type: "set", settings: { hosts: { sbx: false } } } });
	await od.waitFor(() => toPI().length > n, 3000, "save reply");
	const p = toPI().at(-1)!.payload as { saved: boolean; settings: { hosts: Record<string, boolean> } };
	assert.equal(p.saved, true);
	assert.deepEqual(p.settings.hosts, { sbx: false, local: true });
	await od.waitFor(() => (od.globalSettings.settings as { hosts?: object } | undefined)?.hosts !== undefined, 3000, "persisted");
	const calls = () => (existsSync(sbxLog) ? readFileSync(sbxLog, "utf8").trim().split("\n").length : 0);
	const before = calls();
	od.send({ event: "sendToPlugin", action: od.actionUUID, context: "k00", payload: { type: "set", settings: { lsIntervalSeconds: 10 } } });
	await new Promise((r) => setTimeout(r, 11_000)); // a full list round
	assert.equal(calls(), before, "no sbx call while off");
	assert.equal(od.label("k00"), "blocked", "local key untouched");
	od.send({ event: "sendToPlugin", action: od.actionUUID, context: "k00", payload: { type: "set", settings: { hosts: { sbx: true } } } });
	await od.waitFor(() => calls() > before, 3000, "sbx listed again at once");
});

test("killing the plugin (SIGKILL) also ends the local watcher", async () => {
	const fifoUsers = () => {
		let n = 0;
		for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
			try {
				if (readdirSync(`/proc/${pid}/fd`).some((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === fifo; } catch { return false; } })) n++;
			} catch { /* gone or not ours */ }
		}
		return n;
	};
	assert.ok(fifoUsers() > 0, "watcher holds the FIFO while the plugin runs");
	od.kill9();
	const end = Date.now() + 5000;
	while (fifoUsers() > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	assert.equal(fifoUsers(), 0, "watcher exited after the plugin died");
});
