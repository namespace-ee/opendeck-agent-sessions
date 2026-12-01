// macOS UI against a fake osascript (dev/fake/osascript) that runs each window's launcher as a process: runs anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MAC_TERMINALS, MacUi, formatRef, parseRef, pickTerminal, shq, startTimeOf } from "../src/ui/macos.ts";

const fakeOsa = join(dirname(fileURLToPath(import.meta.url)), "../../dev/fake/osascript");

function setup(terminal: (typeof MAC_TERMINALS)[number] = "ghostty") {
	const t = mkdtempSync(join(tmpdir(), "deck-mac-"));
	process.env.DECK_FAKE_OSA = join(t, "windows");
	process.env.DECK_FAKE_LOG = join(t, "log");
	const ui = new MacUi({ terminal, osascript: fakeOsa, dir: join(t, "launch"), installed: () => true });
	const log = () => (existsSync(join(t, "log")) ? readFileSync(join(t, "log"), "utf8").trim().split("\n") : []);
	return { t, ui, log };
}

async function until(cond: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await cond())) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

test("handles parse and format; another UI's handle is not one, nor one without a start time", () => {
	assert.deepEqual(parseRef("ghostty:20C76D9E-6CFB-4CBB-A06B-589EFC4E5AA0:123:1796124886000"), { terminal: "ghostty", key: "20C76D9E-6CFB-4CBB-A06B-589EFC4E5AA0", pid: 123, start: 1796124886000 });
	assert.equal(formatRef({ terminal: "terminal", key: "16464", pid: 0, start: 0 }), "terminal:16464:0:0");
	assert.equal(parseRef("ghostty:20C76D9E-6CFB-4CBB-A06B-589EFC4E5AA0:123"), undefined, "an early handle: treated as closed");
	assert.equal(parseRef("konsole:123:456"), undefined);
	assert.equal(parseRef(undefined), undefined);
});

test("shq quotes anything for sh", () => {
	assert.equal(shq("plain"), "'plain'");
	assert.equal(shq("it's"), `'it'\\''s'`);
});

test("open runs argv in the window through a launcher: arguments intact, launcher gone, PID is argv's", async () => {
	const { t, ui, log } = setup();
	const out = join(t, "out");
	const ref = (await ui.open("local • task • blocked", ["sh", "-c", 'printf "%s|%s" "$1" "$PWD" > "$2"; exec sleep 60', "x", "it's a  \"test\" $HOME", out]))!;
	const r = parseRef(ref)!;
	assert.ok(r && r.pid > 0, `handle carries the PID: ${ref}`);
	await until(() => existsSync(out) && readFileSync(out, "utf8").includes("|"));
	assert.equal(readFileSync(out, "utf8"), `it's a  "test" $HOME|${process.env.HOME}`, "argument as given, run in the home directory");
	assert.deepEqual(readdirSync(join(t, "launch")), [], "launcher and PID file removed");
	assert.equal(ui.isOpen(ref), true);
	assert.ok(log().some((l) => l === `osascript title ${r.key} local • task • blocked`), "titled at once");
	ui.close(ref);
});

test("the window runs argv with the plugin's PATH, not the terminal's bare one", async () => {
	const { t, ui } = setup();
	const out = join(t, "path");
	const ref = (await ui.open("t", ["sh", "-c", 'printf %s "$PATH" > "$1"; exec sleep 60', "x", out]))!;
	await until(() => existsSync(out) && readFileSync(out, "utf8").length > 0);
	assert.equal(readFileSync(out, "utf8"), process.env.PATH);
	ui.close(ref);
});

test("close stops only the process the window was opened with: a reused PID (other start time) is left alone", async () => {
	const { ui } = setup("terminal");
	const ref = (await ui.open("t", ["sleep", "60"]))!;
	const r = parseRef(ref)!;
	assert.equal(r.start, startTimeOf(r.pid), "start time recorded");
	ui.close(formatRef({ ...r, start: r.start - 1000 })); // same window, the PID now someone else's
	await new Promise((res) => setTimeout(res, 300));
	assert.ok(alive(r.pid), "not killed");
	await ui.refresh();
	ui.close(ref);
	await until(() => !alive(r.pid));
});

test("refresh follows the terminal: a window whose process ended is closed", async () => {
	const { ui } = setup();
	const ref = (await ui.open("t", ["sleep", "60"]))!;
	await ui.refresh();
	assert.equal(ui.isOpen(ref), true);
	process.kill(parseRef(ref)!.pid, "SIGTERM");
	await until(async () => (await ui.refresh(), !ui.isOpen(ref)));
	await assert.rejects(ui.focus(ref), /not an open Ghostty window/);
});

test("focus and title go to that window; a handle for another terminal is not open", async () => {
	const { ui, log } = setup("iterm");
	const ref = (await ui.open("t", ["sleep", "60"]))!;
	const key = parseRef(ref)!.key;
	await ui.focus(ref);
	await ui.setTitle(ref, "local • task • working");
	assert.ok(log().includes(`osascript focus ${key}`));
	assert.ok(log().includes(`osascript title ${key} local • task • working`));
	assert.equal(ui.isOpen(ref.replace(/^iterm:/, "ghostty:")), false);
	ui.close(ref);
});

test("close stops the session's process; Terminal.app's window is closed after it", async () => {
	const { ui, log } = setup("terminal");
	const ref = (await ui.open("t", ["sleep", "60"]))!;
	const { pid, key } = parseRef(ref)!;
	ui.close(ref);
	assert.equal(ui.isOpen(ref), false, "at once");
	await until(() => !alive(pid));
	await until(() => log().includes(`osascript close ${key}`));
});

test("terminal choice: offered by name; switching makes the other terminal's windows closed and opens in the new one", async () => {
	const { ui, log } = setup("ghostty");
	assert.deepEqual(ui.terminalChoices(), [{ id: "ghostty", name: "Ghostty" }, { id: "iterm", name: "iTerm2" }, { id: "terminal", name: "Terminal.app" }]);
	const onlyTwo = new MacUi({ terminal: "ghostty", osascript: fakeOsa, installed: (t) => t !== "iterm" });
	assert.deepEqual(onlyTwo.terminalChoices().map((c) => c.id), ["ghostty", "terminal"], "only installed ones are offered");
	const ref = (await ui.open("t", ["sleep", "60"]))!;
	await ui.setTerminal("iterm");
	assert.equal(ui.id, "macos-iterm");
	assert.equal(ui.isOpen(ref), false, "a Ghostty window, not iTerm2's");
	const ref2 = (await ui.open("t", ["sleep", "60"]))!;
	assert.match(ref2, /^iterm:/);
	assert.ok(log().some((l) => l.startsWith("osascript list")), "refreshed for the new terminal");
	await assert.rejects(ui.setTerminal("konsole"), /no such terminal/);
	process.kill(parseRef(ref)!.pid);
	ui.close(ref2);
});

test("pickTerminal: DECK_TERMINAL wins, a wrong one is an error", async () => {
	assert.equal(await pickTerminal("iterm"), "iterm");
	await assert.rejects(pickTerminal("konsole"), /DECK_TERMINAL must be one of ghostty, iterm, terminal/);
	assert.ok(MAC_TERMINALS.includes(await pickTerminal("")));
});
