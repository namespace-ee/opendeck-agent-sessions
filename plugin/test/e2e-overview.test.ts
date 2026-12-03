// End to end, overview keys only: built plugin ↔ fake OpenDeck, fake sbx/claude/codex/konsole/qdbus6 (dev/fake), the
// real environment watcher. No session key is placed, so what runs is only what the overview keys ask for. Claude's
// supervisor is played by a `sleep` named in $HOME/.claude/daemon.status.json, as the real one writes it.
// Run `npm run build` first. Against the real `claude agents` / `codex agents`: e2e-real-overview.test.ts (opt-in).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck, linuxOnly } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "ee.namespace.agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-overview-"));
const agentsFile = join(tmp, "agents.json");
const log = join(tmp, "fake.log");
const fifo = join(tmp, "claude-watch.fifo");
const home = join(tmp, "home");
const loggedOut = join(tmp, "logged-out");
const statusFile = join(home, ".claude", "daemon.status.json");
mkdirSync(join(home, ".claude"), { recursive: true });
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const konsoles = () => logLines().filter((l) => l.startsWith("konsole "));
const row = (id: string, state: string) => ({ id, sessionId: `${id}-uuid`, name: `task ${id}`, startedAt: 1, state, kind: "background", status: "idle", cwd: "/x" });
const svg = (ctx: string) => Buffer.from(od.images.get(ctx)!.split(",")[1], "base64").toString();
const bg = (ctx: string) => /<rect[^>]*fill="([^"]+)"/.exec(svg(ctx))?.[1];
const tint = (ctx: string) => /<g color="([^"]+)"/.exec(svg(ctx))?.[1];
const GREY = "#8b949e", BLUE = "#1f6feb";

let od: FakeOpenDeck;
let supervisor: ChildProcess | undefined;

before(async () => {
	writeFileSync(agentsFile, JSON.stringify([row("aaaa1111", "working"), row("bbbb2222", "done"), row("cccc3333", "done")]));
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		CLAUDE_CONFIG_DIR: "",
		DECK_SBX: join(fake, "sbx"),
		DECK_UI: "plasma6",
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: log,
		DECK_FAKE_LOGGED_OUT: loggedOut,
		DECK_FIFO: fifo,
		DECK_DEBOUNCE: "0.05",
		DECK_POLL: "0.2",
	}, { settings: { hosts: { local: false }, longPressMs: 300 } });
	await od.start();
});

after(async () => {
	supervisor?.kill("SIGKILL");
	await od?.stop();
	for (const l of konsoles()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("an overview key watches its sandbox: Codex without a daemon is offline (grey on black); its login is checked", async () => {
	od.placeOverview("o1", { host: "sbx", env: "local", agent: "codex", count: false });
	await od.waitFor(() => od.texts("o1").length > 0, 5000, "drawn");
	assert.deepEqual(od.texts("o1"), ["local", "Codex"], "where on top, the agent below");
	await od.waitFor(() => logLines().some((l) => /^sbx exec -i local env DECK_AGENTS=claude codex .*env\.sh$/.test(l)), 5000, "a watcher in its sandbox");
	await od.waitFor(() => logLines().includes("codex login status"), 5000, "told to check Codex's login");
	assert.equal(bg("o1"), "#000000");
	assert.equal(tint("o1"), GREY);
	assert.ok(!logLines().includes("claude auth status"), "no key shows Claude there: its login isn't checked");
});

test("its press opens `codex agents` in the sandbox, in a Konsole window it then tracks with the session windows", async () => {
	od.keyDown("o1", od.overviewUUID);
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => konsoles().length === 1, 5000, "konsole launch");
	assert.match(konsoles()[0], /^konsole \d+ --separate --workdir \S+\/home -p tabtitle=local • Codex • agents -e \S+\/sbx exec -it local codex agents$/);
	const saved = () => (od.globalSettings.windows as Record<string, string> | undefined)?.["overview:sbx/local/codex"];
	await od.waitFor(() => !!saved(), 5000, "window saved");
	assert.match(saved()!, /^konsole:\d+:\d+$/);
});

test("a second press focuses that window; a long press replaces it, on release", { skip: linuxOnly }, async () => {
	const pid = Number(/^konsole (\d+)/.exec(konsoles()[0])![1]);
	od.keyDown("o1", od.overviewUUID);
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => logLines().some((l) => l.includes("unloadScript deck-focus-")), 5000, "kwin focus");
	assert.match(readFileSync(`${log}.kwin.js`, "utf8"), new RegExp(`w\\.pid === ${pid}\\b`));
	assert.equal(konsoles().length, 1, "no second window");

	od.keyDown("o1", od.overviewUUID);
	await new Promise((r) => setTimeout(r, 450));
	assert.equal(konsoles().length, 1, "nothing yet while held");
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => konsoles().length === 2, 5000, "fresh window");
	await new Promise((r) => setTimeout(r, 300));
	assert.throws(() => process.kill(pid, 0), "old window closed");
});

test("set from the panel to Claude with a count: stored with the key; its supervisor up: blue, with the bubble", async () => {
	od.placeOverview("o2", {}, 3, 1);
	await od.waitFor(() => od.texts("o2").join(" ") === "set up in settings", 5000, "unset key");
	od.fromPanel("o2", { type: "setKey", key: { host: "sbx", env: "local", agent: "claude", count: true } }, od.overviewUUID);
	const answered = () => od.sent.some((m) => m.event === "sendToPropertyInspector" && m.context === "o2");
	await od.waitFor(() => od.sent.some((m) => m.event === "setSettings" && m.context === "o2") && answered(), 5000, "setSettings and the panel's answer");
	const stored = od.sent.find((m) => m.event === "setSettings" && m.context === "o2")!.payload;
	assert.deepEqual(stored, { host: "sbx", env: "local", agent: "claude", count: true, folder: "", icon: "" });
	const answer = od.sent.find((m) => m.event === "sendToPropertyInspector" && m.context === "o2")!.payload as { saved?: boolean; key?: object };
	assert.equal(answer.saved, true);
	assert.deepEqual(answer.key, stored);
	await od.waitFor(() => logLines().includes("claude auth status"), 5000, "now Claude's login is checked");
	assert.deepEqual(od.texts("o2"), ["local", "Claude Code"], "no supervisor yet: offline, no bubble");
	assert.equal(tint("o2"), GREY);

	supervisor = spawn("sleep", ["600"], { stdio: "ignore" });
	writeFileSync(statusFile, JSON.stringify({ supervisorPid: supervisor.pid, controlSock: "/nowhere" }));
	await od.waitFor(() => tint("o2") === BLUE, 5000, "online");
	await od.waitFor(() => od.texts("o2").at(-1) === "3", 5000, "bubble with 3 sessions");
	assert.equal(bg("o2"), "#000000");

	writeFileSync(agentsFile, JSON.stringify([row("aaaa1111", "blocked")]));
	writeFileSync(fifo, "\n");
	await od.waitFor(() => od.texts("o2").at(-1) === "1", 5000, "bubble follows the watcher");
	assert.equal(bg("o2"), "#000000", "a blocked session doesn't colour the key");
});

test("the supervisor killed, its status file left behind: red; cleaned up but logged out: yellow", async () => {
	supervisor!.kill("SIGKILL");
	await od.waitFor(() => bg("o2") === "#da3633", 5000, "crashed: red");
	assert.deepEqual(od.texts("o2"), ["local", "Claude Code"], "no count while not online");

	writeFileSync(loggedOut, "");
	rmSync(statusFile);
	await od.waitFor(() => bg("o2") === "#d29922", 5000, "problem: yellow");
	rmSync(loggedOut);
});

test("held 3 s: 'stopping…', its window closed, then `sbx stop`; nothing opens on release", async () => {
	const before = konsoles().length;
	od.keyDown("o1", od.overviewUUID);
	await od.waitFor(() => od.texts("o1").at(-1) === "stopping…" || logLines().includes("sbx stop local"), 4000, "stopping");
	await od.waitFor(() => logLines().includes("sbx stop local"), 5000, "sbx stop");
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => od.texts("o1").at(-1) === "Codex", 5000, "back to the agent's name");
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(konsoles().length, before, "no window opened");
	await od.waitFor(() => !(od.globalSettings.windows as Record<string, string> | undefined)?.["overview:sbx/local/codex"], 3000, "its window forgotten");
});

test("the keys gone: the watcher stops", async () => {
	for (const [ctx, column] of [["o1", 0], ["o2", 1]] as const) {
		od.send({ event: "willDisappear", action: od.overviewUUID, context: ctx, device: "vd", payload: { settings: {}, coordinates: { row: 3, column } } });
	}
	await od.waitFor(() => od.stderr.includes("no key visible: stopping everything"), 5000, "stop");
	await od.waitFor(() => od.stderr.includes("sbx/local: watcher ended"), 5000, "watcher ended");
});
