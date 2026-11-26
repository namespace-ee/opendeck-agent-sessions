// End to end: built plugin ↔ fake OpenDeck, with fake sbx/claude/konsole/qdbus6 (dev/fake).
// Run `npm run build` first (npm test does).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, openSync, closeSync, readdirSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "dev.opendeck-agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-"));
const agentsFile = join(tmp, "agents.json");
const log = join(tmp, "fake.log");
const fifo = join(tmp, "deck-watch.fifo");
const home = join(tmp, "home");

type Row = { id: string; sessionId: string; name: string; startedAt: number; state: string };
const row = (id: string, startedAt: number, state: string): Row & { kind: string; status: string; cwd: string } => ({
	id, sessionId: `${id}-uuid`, name: `task ${id}`, startedAt, state, kind: "background", status: "idle", cwd: "/x",
});
function setAgents(rows: Row[]): void {
	writeFileSync(agentsFile, JSON.stringify(rows));
	// nudge the watcher the way its file notifier does (non-blocking: the watcher holds the FIFO open)
	if (existsSync(fifo)) {
		const fd = openSync(fifo, "w");
		writeFileSync(fd, "\n");
		closeSync(fd);
	}
}
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

let od: FakeOpenDeck;
let keys: string[];

// Settings as an earlier version left them: one of the user's hooks next to ours.
const userHook = { matcher: "", hooks: [{ type: "command", command: "echo mine" }] };
const deckHook = { matcher: "", hooks: [{ type: "command", command: ": DECK_HOOK; exit 0" }] };
mkdirSync(join(home, ".claude"), { recursive: true });
writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ theme: "auto", hooks: { Stop: [userHook, deckHook], SessionEnd: [deckHook] } }));

before(async () => {
	setAgents([row("aaaa1111", 1000, "working"), row("bbbb2222", 2000, "blocked")]);
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home, // setup and the watcher run "inside the sandbox" = locally: keep them away from real settings
		DECK_SBX: join(fake, "sbx"),
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: fifo,
		DECK_DEBOUNCE: "0.05",
	});
	await od.start();
	keys = od.placeGrid(2, 5);
});

after(async () => {
	await od?.stop();
	for (const l of logLines()) {
		const m = /^konsole (\d+) /.exec(l);
		if (m) try { process.kill(Number(m[1])); } catch { /* gone */ }
	}
});

test("removes the nudge hooks earlier versions installed, keeps the user's", async () => {
	const read = () => JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
	await od.waitFor(() => !JSON.stringify(read()).includes("DECK_HOOK"), 8000, "hook removal"); // runs alongside the watcher
	assert.deepEqual(read(), { theme: "auto", hooks: { Stop: [userHook] } });
});

test("first snapshot fills keys in sort order, the rest stay empty", async () => {
	await od.waitFor(() => od.label("k00") === "working" && od.label("k01") === "blocked", 8000, "first states");
	for (const k of keys.slice(2)) assert.equal(od.label(k), "", `${k} empty`);
});

test("a nudge updates a key within a second, other keys keep their place", async () => {
	const t0 = Date.now();
	setAgents([row("aaaa1111", 1000, "done"), row("bbbb2222", 2000, "blocked"), row("cccc3333", 500, "working")]);
	await od.waitFor(() => od.label("k00") === "done", 3000, "done on k00");
	assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
	await od.waitFor(() => od.label("k02") === "working", 3000, "new session on k02");
	assert.equal(od.label("k01"), "blocked", "sticky: the earlier-started new session did not move others");
});

test("short press opens one attach window for that session", async () => {
	od.keyDown("k01");
	od.keyUp("k01");
	await od.waitFor(() => logLines().some((l) => l.startsWith("konsole ")), 5000, "konsole launch");
	const launch = logLines().find((l) => l.startsWith("konsole "))!;
	assert.match(launch, /^konsole \d+ --separate -p tabtitle=local • task bbbb2222 • blocked -e \S+\/sbx exec -it local claude attach bbbb2222$/);
});

test("second short press focuses that window through a one-shot KWin script", async () => {
	const pid = Number(/^konsole (\d+)/.exec(logLines().find((l) => l.startsWith("konsole "))!)![1]);
	od.keyDown("k01");
	od.keyUp("k01");
	await od.waitFor(() => logLines().some((l) => l.includes("unloadScript")), 5000, "kwin script");
	const calls = logLines().filter((l) => l.startsWith("qdbus6 "));
	assert.match(calls[0], /loadScript \S+deck-focus-\S+\.js deck-focus-/);
	assert.match(calls[1], /\/Scripting\/Script7 org\.kde\.kwin\.Script\.run/);
	assert.match(calls[2], /unloadScript deck-focus-/);
	assert.match(readFileSync(`${log}.kwin.js`, "utf8"), new RegExp(`w\\.pid === ${pid}\\b`));
	assert.equal(logLines().filter((l) => l.startsWith("konsole ")).length, 1, "no second window");
});

test("long press replaces the window with a fresh attach", async () => {
	const first = Number(/^konsole (\d+)/.exec(logLines().find((l) => l.startsWith("konsole "))!)![1]);
	od.keyDown("k01");
	await new Promise((r) => setTimeout(r, 800));
	od.keyUp("k01");
	await od.waitFor(() => logLines().filter((l) => l.startsWith("konsole ")).length === 2, 5000, "second konsole");
	await new Promise((r) => setTimeout(r, 300));
	assert.throws(() => process.kill(first, 0), "old window closed");
});

test("slot map and windows are persisted in global settings", async () => {
	await od.waitFor(() => !!(od.globalSettings.slots as object | undefined) && Object.keys(od.globalSettings.windows ?? {}).length === 1, 5000, "persist");
	const slots = od.globalSettings.slots as Record<string, { slot: number }>;
	assert.equal(slots["aaaa1111-uuid"].slot, 0);
	assert.equal(slots["bbbb2222-uuid"].slot, 1);
	assert.equal(slots["cccc3333-uuid"].slot, 2);
});

test("open window follows its session: title on every change, taskbar attention only while blocked", async () => {
	const pid = Number(/^konsole (\d+)/.exec(logLines().filter((l) => l.startsWith("konsole ")).at(-1)!)![1]);
	const titleCalls = () => logLines().filter((l) => l.startsWith(`qdbus6 org.kde.konsole-${pid} /Sessions/1`));
	const kwinScript = () => readFileSync(`${log}.kwin.js`, "utf8");

	setAgents([row("aaaa1111", 1000, "done"), row("bbbb2222", 2000, "working"), row("cccc3333", 500, "working")]);
	await od.waitFor(() => titleCalls().some((l) => l.endsWith("setTitle 1 local • task bbbb2222 • working")), 4000, "title -> working");
	assert.ok(titleCalls().some((l) => l.endsWith("setTabTitleFormat 0 local • task bbbb2222 • working")), "format set too");
	await od.waitFor(() => /demandsAttention = false/.test(kwinScript()), 4000, "attention off");
	assert.match(kwinScript(), new RegExp(`w\\.pid === ${pid}\\b`));

	setAgents([row("aaaa1111", 1000, "done"), row("bbbb2222", 2000, "blocked"), row("cccc3333", 500, "working")]);
	await od.waitFor(() => titleCalls().some((l) => l.endsWith("setTitle 1 local • task bbbb2222 • blocked")), 4000, "title -> blocked");
	await od.waitFor(() => /demandsAttention = true/.test(kwinScript()), 4000, "attention on");
	const n = titleCalls().length;
	setAgents([row("aaaa1111", 1000, "done"), row("bbbb2222", 2000, "blocked"), row("cccc3333", 500, "done")]);
	await od.waitFor(() => od.label("k02") === "done", 3000, "other session changed");
	await new Promise((r) => setTimeout(r, 500));
	assert.equal(titleCalls().length, n, "no title calls when this window's session didn't change");
});

test("two keys held together for the long-press time swap their sessions; no window opens", async () => {
	const konsoles = () => logLines().filter((l) => l.startsWith("konsole ")).length;
	const before = konsoles();
	const [l0, l1] = [od.label("k00"), od.label("k01")];
	assert.notEqual(l0, l1, "precondition: different sessions");
	const chord = async (a: string, b: string, holdMs: number) => {
		od.keyDown(a);
		await new Promise((r) => setTimeout(r, 150));
		od.keyDown(b);
		await new Promise((r) => setTimeout(r, holdMs));
		od.keyUp(a);
		od.keyUp(b);
	};

	await chord("k00", "k01", 300); // released before the long-press time: nothing
	await new Promise((r) => setTimeout(r, 900));
	assert.deepEqual([od.label("k00"), od.label("k01")], [l0, l1], "early release: no swap");

	await chord("k00", "k01", 800);
	await od.waitFor(() => od.label("k00") === l1 && od.label("k01") === l0, 3000, "swapped");
	await new Promise((r) => setTimeout(r, 300));
	assert.equal(konsoles(), before, "no short or long press action on either key");

	await chord("k01", "k00", 800); // swap back for the following tests
	await od.waitFor(() => od.label("k00") === l0 && od.label("k01") === l1, 3000, "swapped back");
});

test("a two-key hold onto an empty key moves the session there", async () => {
	const l1 = od.label("k01");
	assert.equal(od.label("k10"), "", "precondition: k10 empty");
	od.keyDown("k01");
	od.keyDown("k10");
	await new Promise((r) => setTimeout(r, 800));
	od.keyUp("k01");
	od.keyUp("k10");
	await od.waitFor(() => od.label("k10") === l1 && od.label("k01") === "", 3000, "moved");
	od.keyDown("k10");
	od.keyDown("k01");
	await new Promise((r) => setTimeout(r, 800));
	od.keyUp("k10");
	od.keyUp("k01");
	await od.waitFor(() => od.label("k01") === l1, 3000, "moved back");
});

test("claude rm frees the key at once", async () => {
	setAgents([row("bbbb2222", 2000, "blocked"), row("cccc3333", 500, "working")]);
	await od.waitFor(() => od.label("k00") === "", 3000, "k00 empty");
	assert.equal(od.label("k01"), "blocked");
});

test("a newly placed key gets its image twice (again ~0.5 s later, for OpenDeck's setup race)", async () => {
	const sets = () => od.sent.filter((m) => m.event === "setImage" && m.context === "knew").length;
	od.send({ event: "willAppear", action: od.actionUUID, context: "knew", device: "vd", payload: { settings: {}, coordinates: { row: 3, column: 0 }, controller: "Keypad", state: 0 } });
	await od.waitFor(() => sets() >= 1, 2000, "first image");
	await od.waitFor(() => sets() >= 2, 2000, "repeat image");
	od.send({ event: "willDisappear", action: od.actionUUID, context: "knew", device: "vd", payload: { settings: {}, coordinates: { row: 3, column: 0 } } });
});

test("settings panel: shows current settings, saves a change, rejects out-of-range values", async () => {
	const toPI = () => od.sent.filter((m) => m.event === "sendToPropertyInspector");
	od.send({ event: "propertyInspectorDidAppear", action: od.actionUUID, context: "k00", device: "vd" });
	await od.waitFor(() => toPI().length >= 1, 3000, "settings to the panel");
	assert.deepEqual(toPI()[0].payload, { type: "settings", settings: { timeoutMinutes: 30, lsIntervalSeconds: 30, longPressMs: 600 } });
	assert.equal(toPI()[0].context, "k00");

	od.send({ event: "sendToPlugin", action: od.actionUUID, context: "k00", payload: { type: "set", settings: { timeoutMinutes: 5 } } });
	await od.waitFor(() => toPI().length >= 2, 3000, "save reply");
	assert.equal((toPI()[1].payload as { saved: boolean }).saved, true);
	await od.waitFor(() => (od.globalSettings.settings as { timeoutMinutes?: number } | undefined)?.timeoutMinutes === 5, 3000, "persisted");

	od.send({ event: "sendToPlugin", action: od.actionUUID, context: "k00", payload: { type: "set", settings: { longPressMs: 50 } } });
	await od.waitFor(() => toPI().length >= 3, 3000, "reject reply");
	const p = toPI()[2].payload as { error?: string; settings: { longPressMs: number } };
	assert.match(p.error ?? "", /longPressMs must be 200–3000/);
	assert.equal(p.settings.longPressMs, 600, "unchanged");
});

test("killing the plugin (SIGKILL) also ends its watcher, so no sandbox is kept awake", async () => {
	// processes holding the watcher's FIFO open = live watchers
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
