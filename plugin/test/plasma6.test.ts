// Plasma 6 window handles: a handle names one Konsole process, not just a PID (persisted handles outlive
// their process; after a reboot the PID can belong to another Konsole window).
import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { Plasma6Ui, formatRef, parseRef, startTimeOf, workDir } from "../src/ui/plasma6.ts";

const fakeKonsole = join(dirname(fileURLToPath(import.meta.url)), "../../dev/fake/konsole");

async function until(cond: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!cond()) {
		if (Date.now() > end) throw new Error("timed out");
		await new Promise((r) => setTimeout(r, 20));
	}
}

test("handles parse and format; old pid-only handles are not accepted", () => {
	assert.deepEqual(parseRef("konsole:123:456"), { pid: 123, start: 456 });
	assert.equal(formatRef({ pid: 123, start: 456 }), "konsole:123:456");
	assert.equal(parseRef("konsole:123"), undefined);
	assert.equal(parseRef("w:1"), undefined);
	assert.equal(parseRef(undefined), undefined);
});

test("workDir: the session's directory if it exists here, else home (never the plugin's own)", () => {
	const dir = dirname(fakeKonsole);
	const home = tmpdir();
	assert.equal(workDir(dir, home), dir);
	assert.equal(workDir("/no/such/dir", home), home);
	assert.equal(workDir(fakeKonsole, home), home, "a file is not a directory");
	assert.equal(workDir("dev", home), home, "relative: would resolve against the plugin's own directory");
	assert.equal(workDir(undefined, home), home);
	assert.equal(workDir(undefined, "/no/such/home"), "/", "no home either");
});

test("startTimeOf reads field 22 of /proc/<pid>/stat; undefined for no such process", () => {
	const t = startTimeOf(process.pid);
	assert.ok(Number.isInteger(t) && t! > 0);
	assert.equal(startTimeOf(process.pid), t, "stable");
	assert.equal(startTimeOf(2 ** 22 + 1), undefined);
});

test("a handle whose PID now runs another Konsole is closed: not open, not focused, not killed", async () => {
	const ui = new Plasma6Ui({ konsole: fakeKonsole, qdbus: "false" });
	const ref = (await ui.open("t", ["true"]))!;
	const real = parseRef(ref)!;
	assert.ok(real, `handle carries pid and start time: ${ref}`);
	await until(() => ui.isOpen(ref)); // once the fake has exec'd and is named konsole

	const reused = formatRef({ pid: real.pid, start: real.start + 1 }); // same PID, other process
	assert.equal(ui.isOpen(reused), false);
	assert.equal(ui.isOpen(`konsole:${real.pid}`), false, "old pid-only handle");
	await assert.rejects(ui.focus(reused), /not an open Konsole window/);
	await assert.rejects(ui.setTitle(reused, "x"), /not an open Konsole window/);
	ui.close(reused);
	await new Promise((r) => setTimeout(r, 200));
	assert.equal(ui.isOpen(ref), true, "the other window survives");

	ui.close(ref);
	await until(() => !ui.isOpen(ref));
});
