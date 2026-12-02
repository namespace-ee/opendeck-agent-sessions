// End to end, overview keys only: built plugin ↔ fake OpenDeck, fake sbx/claude/konsole/qdbus6 (dev/fake).
// No session key is placed, so what runs is only what the overview keys ask for. Run `npm run build` first.
// Against the real `claude agents` / `codex agents`: e2e-real-overview.test.ts (opt-in).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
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
mkdirSync(home);
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const konsoles = () => logLines().filter((l) => l.startsWith("konsole "));
const row = (id: string, state: string) => ({ id, sessionId: `${id}-uuid`, name: `task ${id}`, startedAt: 1, state, kind: "background", status: "idle", cwd: "/x" });

let od: FakeOpenDeck;

before(async () => {
	writeFileSync(agentsFile, JSON.stringify([row("aaaa1111", "working"), row("bbbb2222", "done"), row("cccc3333", "done")]));
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		DECK_SBX: join(fake, "sbx"),
		DECK_UI: "plasma6",
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: fifo,
		DECK_DEBOUNCE: "0.05",
	}, { settings: { hosts: { local: false }, longPressMs: 300 } });
	await od.start();
});

after(async () => {
	await od?.stop();
	for (const l of konsoles()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("an overview key that doesn't count starts nothing", async () => {
	od.placeOverview("o1", { host: "sbx", env: "local", agent: "codex", count: false });
	await od.waitFor(() => od.texts("o1").length > 0, 5000, "drawn");
	assert.deepEqual(od.texts("o1"), ["Codex", "local"]);
	await new Promise((r) => setTimeout(r, 500));
	assert.deepEqual(logLines().filter((l) => l.startsWith("sbx ")), [], "no sbx events, no exec");
});

test("its press opens `codex agents` in the sandbox, in a Konsole window it then tracks", async () => {
	od.keyDown("o1", od.overviewUUID);
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => konsoles().length === 1, 5000, "konsole launch");
	assert.match(konsoles()[0], /^konsole \d+ --separate --workdir \S+\/home -p tabtitle=local • Codex • agents -e \S+\/sbx exec -it local codex agents$/);
	await od.waitFor(() => !!(od.globalSettings.overviews as Record<string, string> | undefined)?.["sbx/local/codex"], 5000, "window saved");
	assert.match((od.globalSettings.overviews as Record<string, string>)["sbx/local/codex"], /^konsole:\d+:\d+$/);
});

test("a second press focuses that window; a long press replaces it", { skip: linuxOnly }, async () => {
	const pid = Number(/^konsole (\d+)/.exec(konsoles()[0])![1]);
	od.keyDown("o1", od.overviewUUID);
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => logLines().some((l) => l.includes("unloadScript deck-focus-")), 5000, "kwin focus");
	assert.match(readFileSync(`${log}.kwin.js`, "utf8"), new RegExp(`w\\.pid === ${pid}\\b`));
	assert.equal(konsoles().length, 1, "no second window");

	od.keyDown("o1", od.overviewUUID);
	await new Promise((r) => setTimeout(r, 450));
	od.keyUp("o1", od.overviewUUID);
	await od.waitFor(() => konsoles().length === 2, 5000, "fresh window");
	await new Promise((r) => setTimeout(r, 300));
	assert.throws(() => process.kill(pid, 0), "old window closed");
});

test("counting, set from the panel: stored with the key, then only that sandbox is watched and the bubble shows its sessions", async () => {
	od.placeOverview("o2", {}, 3, 1);
	await od.waitFor(() => od.texts("o2").join(" ") === "set up in settings", 5000, "unset key");
	od.fromPanel("o2", { type: "setKey", key: { host: "sbx", env: "local", agent: "claude", count: true } }, od.overviewUUID);
	const answered = () => od.sent.some((m) => m.event === "sendToPropertyInspector" && m.context === "o2");
	await od.waitFor(() => od.sent.some((m) => m.event === "setSettings" && m.context === "o2") && answered(), 5000, "setSettings and the panel's answer");
	const stored = od.sent.find((m) => m.event === "setSettings" && m.context === "o2")!.payload;
	assert.deepEqual(stored, { host: "sbx", env: "local", agent: "claude", count: true, folder: "" });
	const answer = od.sent.find((m) => m.event === "sendToPropertyInspector" && m.context === "o2")!.payload as { saved?: boolean; key?: object };
	assert.equal(answer.saved, true);
	assert.deepEqual(answer.key, stored);

	await od.waitFor(() => od.texts("o2").at(-1) === "3", 8000, "bubble with 3 sessions");
	assert.deepEqual(od.texts("o2"), ["Claude Code", "local", "3"]);
	assert.ok(logLines().some((l) => /^sbx exec -i local env DECK_AGENTS=claude codex .*env\.sh$/.test(l)), "one watcher in that sandbox");

	writeFileSync(agentsFile, JSON.stringify([row("aaaa1111", "blocked")]));
	writeFileSync(fifo, "\n");
	await od.waitFor(() => od.texts("o2").at(-1) === "1", 5000, "bubble follows the watcher");
	assert.match(Buffer.from(od.images.get("o2")!.split(",")[1], "base64").toString(), /<circle[^>]*fill="#d29922"/, "yellow: blocked");
});

test("the counting key gone: its watcher stops", async () => {
	od.send({ event: "willDisappear", action: od.overviewUUID, context: "o2", device: "vd", payload: { settings: {}, coordinates: { row: 3, column: 1 } } });
	await od.waitFor(() => od.stderr.includes("no key visible: stopping everything"), 5000, "stop");
	await od.waitFor(() => od.stderr.includes("sbx/local: watcher ended"), 5000, "watcher ended");
});
