import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeSessions } from "../src/core/claude.ts";
import { parseWatcherLine } from "../src/core/watcher.ts";
import { SbxLifecycle } from "../src/core/sbx.ts";

test("watcher lines: agents, a Claude snap as printed, heartbeat; garbage is null", () => {
	assert.deepEqual(parseWatcherLine(`{"t":"agents","states":{"claude":"up","codex":"down","x":"weird"}}`), { t: "agents", states: { claude: "up", codex: "down" }, health: {} });
	assert.deepEqual(
		parseWatcherLine(`{"t":"agents","states":{"claude":"up","codex":"down"},"health":{"claude":"crashed","codex":"offline","x":"meh"}}`),
		{ t: "agents", states: { claude: "up", codex: "down" }, health: { claude: "crashed", codex: "offline" } },
	);
	const snap = parseWatcherLine(`{"t":"snap","agent":"claude","sessions":[{"id":"7fad2188","sessionId":"7fad2188-aaaa","name":"t9-v2","startedAt":1795683932000,"state":"done","status":"idle"}]}`);
	assert.equal(snap?.t === "snap" && snap.agent, "claude");
	assert.deepEqual(parseClaudeSessions(snap?.t === "snap" ? snap.sessions : null), [
		{ id: "7fad2188", sessionId: "7fad2188-aaaa", name: "t9-v2", startedAt: 1795683932000, state: "done" },
	]);
	assert.deepEqual(parseWatcherLine(`{"t":"hb"}`), { t: "hb" });
	assert.equal(parseWatcherLine("bash: claude: command not found"), null);
	assert.equal(parseWatcherLine(`{"t":"other"}`), null);
});

test("Claude sessions: malformed rows skipped, unknown state is working, missing name is the id", () => {
	const r = parseClaudeSessions([{ id: "a", sessionId: "a1", state: "thinking" }, { id: 3 }]);
	assert.equal(r.length, 1);
	assert.equal(r[0].state, "working");
	assert.equal(r[0].name, "a");
	assert.deepEqual(parseClaudeSessions("nope"), []);
});

test("sbx events: the list once the snapshot is complete, then on every change (sbx v0.50.0 lines)", () => {
	const f = new SbxLifecycle();
	const ev = (action: string, name: string) => JSON.stringify({ action, created_at: "2026-11-26T16:21:44+02:00", id: "f4ff", sandbox_id: "afce", sandbox_name: name, timestamp: "2026-11-28T15:48:42.108+02:00", type: "sandbox.lifecycle" });
	assert.equal(f.line(ev("started", "deck")), undefined, "snapshot still coming");
	assert.equal(f.line(ev("stopped", "tram")), undefined);
	assert.equal(f.line(`{"action":"published","data":{"ports":[]},"sandbox_name":"deck","type":"sandbox.ports"}`), undefined);
	assert.deepEqual(f.line(`{"action":"complete","id":"01fd","timestamp":"2026-11-28T15:53:14.380+02:00","type":"sync"}`), [{ name: "deck", status: "running" }, { name: "tram", status: "stopped" }]);
	assert.deepEqual(f.line(ev("created", "new")), [{ name: "deck", status: "running" }, { name: "new", status: "stopped" }, { name: "tram", status: "stopped" }]);
	assert.deepEqual(f.line(ev("started", "new"))?.find((e) => e.name === "new"), { name: "new", status: "running" });
	assert.equal(f.line(ev("started", "new")), undefined, "no change");
	assert.deepEqual(f.line(ev("deleted", "new")), [{ name: "deck", status: "running" }, { name: "tram", status: "stopped" }]);
	assert.equal(f.line("not json"), undefined);
	assert.equal(f.line(ev("paused", "deck")), undefined, "an action it doesn't know changes nothing");
});
