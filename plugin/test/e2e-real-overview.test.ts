// Overview keys against the REAL agents on this computer (opt-in: DECK_REAL_AGENTS=1; Linux): built plugin ↔ fake
// OpenDeck, the local host with the real `claude` and `codex` (logged in), and dev/real/konsole, a Konsole
// stand-in that runs the window's command in a real pty and records its screen. Reads only: it opens the agents'
// overviews and closes them, and never creates or removes a session, nor stops a daemon (no 3 s hold here: that is
// tested with fakes). `claude agents` / `codex agents` start the agent's supervisor / daemon if it isn't running (as
// they do for you), and leave it to its own lifetime.
//
//   DECK_REAL_AGENTS=1 DECK_REAL_FOLDER=<a folder Claude trusts> node --import tsx --test test/e2e-real-overview.test.ts
//
// DECK_REAL_FOLDER (default: the repo): where the overview starts. Claude asks to trust a folder it doesn't (and
// $HOME every time); the test then fails saying so.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const skip = process.env.DECK_REAL_AGENTS !== "1" ? "set DECK_REAL_AGENTS=1 to run against the real agents" : process.platform !== "linux" ? "Linux only" : false;
const UUID = "ee.namespace.agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);
const folder = process.env.DECK_REAL_FOLDER ?? resolve(here, "../..");

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-real-"));
const log = join(tmp, "fake.log");
const screens = join(tmp, "screens");
mkdirSync(screens);
const logLines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const konsoles = () => logLines().filter((l) => l.startsWith("konsole ")).map((l) => ({ pid: Number(l.split(" ")[1]), line: l }));
const screen = (pid: number) => (existsSync(join(screens, `${pid}.txt`)) ? readFileSync(join(screens, `${pid}.txt`), "utf8") : "");
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const press = (ctx: string) => { od.keyDown(ctx, od.overviewUUID); od.keyUp(ctx, od.overviewUUID); };
const tint = (ctx: string) => /<g color="([^"]+)"/.exec(Buffer.from(od.images.get(ctx)!.split(",")[1], "base64").toString())?.[1];
const BLUE = "#1f6feb";
const windowOf = (target: string) => (od.globalSettings.windows as Record<string, string> | undefined)?.[`overview:${target}`];
/** The real supervisor answers (`claude daemon status`: "control.sock: reachable"). */
const claudeOnline = () => { try { return /reachable/.test(execFileSync("claude", ["daemon", "status"], { encoding: "utf8" })); } catch { return false; } };

let od: FakeOpenDeck;

before(async () => {
	if (skip) return;
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env, // the real HOME: the agents' own login and sessions
		DECK_UI: "plasma6",
		DECK_KONSOLE: resolve(here, "../../dev/real/konsole"),
		DECK_QDBUS: resolve(here, "../../dev/fake/qdbus6"),
		DECK_FAKE_LOG: log,
		DECK_SCREEN_DIR: screens,
	}, { settings: { hosts: { sbx: false }, longPressMs: 300 } }); // this computer only
	await od.start();
});

after(async () => {
	if (skip) return;
	await od.stop();
	for (const k of konsoles()) if (alive(k.pid)) process.kill(k.pid, "SIGTERM");
});

test("Claude: the key shows where, the agent, and its supervisor's health as `claude daemon status` sees it", { skip }, async () => {
	od.placeOverview("c", { host: "local", env: "local", agent: "claude", count: true, folder });
	await od.waitFor(() => od.texts("c").length >= 2, 5000, "drawn");
	assert.deepEqual(od.texts("c").slice(0, 2), ["local", "Claude Code"]);
	if (claudeOnline()) await od.waitFor(() => tint("c") === BLUE, 10_000, "online: blue");
});

test("Claude: a press opens the real agent view in the key's folder, in a window the deck tracks", { skip }, async () => {
	press("c");
	await od.waitFor(() => konsoles().length === 1, 5000, "window");
	const k = konsoles()[0];
	assert.match(k.line, new RegExp(`--workdir ${folder} -p tabtitle=local • Claude Code • agents -e env PATH=\\S+ claude agents$`));
	await od.waitFor(() => /describe a task for a new session|Quick safety check/.test(screen(k.pid)), 30_000, "claude agents on screen");
	assert.doesNotMatch(screen(k.pid), /Quick safety check/, `Claude doesn't trust ${folder}: set DECK_REAL_FOLDER to a folder it trusts`);
	assert.match(screen(k.pid), new RegExp(`New sessions: .*${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), "it dispatches new sessions in the key's folder");
	await od.waitFor(() => /^konsole:\d+:\d+$/.test(String(windowOf("local/local/claude"))), 5000, "handle saved");
});

test("Claude: with its supervisor up (the agent view starts it), blue, and the bubble counts what `claude agents` knows here", { skip }, async () => {
	await od.waitFor(() => tint("c") === BLUE, 20_000, "online: blue");
	assert.ok(claudeOnline(), "claude daemon status agrees");
	const known = (JSON.parse(execFileSync("claude", ["agents", "--json", "--all"], { encoding: "utf8" })) as Array<{ kind: string }>).filter((s) => s.kind === "background").length;
	await od.waitFor(() => /^\d+$/.test(od.texts("c").at(-1) ?? ""), 20_000, "bubble");
	assert.equal(Number(od.texts("c").at(-1)), known, "same number as claude agents --json --all (background)");
});

test("Claude: the next press focuses that window; a long press closes it (and the agent view in it) and opens a fresh one", { skip }, async () => {
	const first = konsoles()[0].pid;
	press("c");
	await od.waitFor(() => logLines().some((l) => l.includes("unloadScript deck-focus-")), 5000, "focus");
	assert.equal(konsoles().length, 1, "no second window");
	const claudeIn = (pid: number) => execFileSync("ps", ["-o", "pid=", "--ppid", String(pid)], { encoding: "utf8" }).trim();
	assert.ok(claudeIn(first), "the pty runner is the window's child");

	od.keyDown("c", od.overviewUUID);
	await new Promise((r) => setTimeout(r, 450));
	od.keyUp("c", od.overviewUUID);
	await od.waitFor(() => konsoles().length === 2, 5000, "fresh window");
	await od.waitFor(() => !alive(first), 5000, "old window gone");
	const second = konsoles()[1].pid;
	await od.waitFor(() => /describe a task for a new session/.test(screen(second)), 30_000, "agent view again");
});

test("Codex: a press opens the real command center; the daemon it starts is then watched and the bubble appears", { skip }, async () => {
	od.placeOverview("x", { host: "local", env: "local", agent: "codex", count: true }, 3, 1);
	await od.waitFor(() => od.texts("x").length >= 2, 5000, "drawn");
	press("x");
	await od.waitFor(() => konsoles().length === 3, 5000, "window");
	const k = konsoles()[2];
	assert.match(k.line, /-p tabtitle=local • Codex • agents -e env PATH=\S+ codex agents$/);
	// Codex shows its own update prompt first when a newer version is out: that is the agent's screen, not ours.
	await od.waitFor(() => /Agent command center|Update available/.test(screen(k.pid)), 30_000, "codex agents on screen");
	const status = JSON.parse(execFileSync("codex", ["app-server", "daemon", "version"], { encoding: "utf8" })) as { status: string };
	assert.equal(status.status, "running", "the overview brought the daemon up (or found it)");
	await od.waitFor(() => /^\d+$/.test(od.texts("x").at(-1) ?? ""), 30_000, "Codex bubble once the watcher sees it up and the channel reports");
	assert.equal(tint("x"), BLUE, "online: blue");
	assert.deepEqual(od.texts("x").slice(0, 2), ["local", "Codex"]);
});
