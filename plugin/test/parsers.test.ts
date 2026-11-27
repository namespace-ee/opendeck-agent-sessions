import { test } from "node:test";
import assert from "node:assert/strict";
import { parseWatcherLine } from "../src/core/claude.ts";
import { parseSbxInspect, parseSbxLs } from "../src/core/sbx.ts";

test("parses a real watcher snap line", () => {
	const line = `{"t":"snap","at":1795683937857,"sessions":[{"id":"7fad2188","sessionId":"7fad2188-aaaa","name":"t9-v2","cwd":"/x","startedAt":1795683932000,"state":"done","status":"idle"}]}`;
	const r = parseWatcherLine(line);
	assert.deepEqual(r, {
		t: "snap",
		at: 1795683937857,
		sessions: [{ id: "7fad2188", sessionId: "7fad2188-aaaa", name: "t9-v2", startedAt: 1795683932000, state: "done" }],
	});
});

test("heartbeat, garbage and unknown states", () => {
	assert.deepEqual(parseWatcherLine(`{"t":"hb","at":5}`), { t: "hb", at: 5 });
	assert.equal(parseWatcherLine("bash: claude: command not found"), null);
	assert.equal(parseWatcherLine(`{"t":"other"}`), null);
	const r = parseWatcherLine(`{"t":"snap","at":1,"sessions":[{"id":"a","sessionId":"a1","state":"thinking"},{"id":3}]}`);
	assert.equal(r?.t, "snap");
	if (r?.t === "snap") {
		assert.equal(r.sessions.length, 1, "malformed row skipped");
		assert.equal(r.sessions[0].state, "working", "unknown future state treated as busy");
		assert.equal(r.sessions[0].name, "a", "missing name falls back to id");
	}
});

test("parses real sbx ls --format json output", () => {
	const json = `[{"name":"deck","id":"dbd4","agent":"shell","status":"running","last_used_at":"2026-11-26T09:25:50.620985416Z","workspaces":["/mnt/sandbox"],"created_at":"2026-11-26T08:35:10Z"},
	{"name":"tram","id":"a51e","agent":"claude","status":"stopped","last_used_at":"2026-10-16T15:00:54.008982514Z","workspaces":[],"created_at":"x"}]`;
	const r = parseSbxLs(json);
	assert.deepEqual(r.map((x) => [x.name, x.status]), [["deck", "running"], ["tram", "stopped"]]);
	assert.equal(r[0].lastUsedAt, Date.parse("2026-11-26T09:25:50.620Z"));
	assert.throws(() => parseSbxLs("{}"));
});

test("sbx inspect: sessions as the daemon counts them (sbx v0.50.0 output); anything else is unknown", () => {
	const real = `{"name":"deck","agent":"shell","kits":[],"state":"running","uptime":"19h","workspace":"/mnt/sandbox/deck","runtime_mounts":[],"sessions":4,"daemon_version":"v0.50.0","daemon_uptime":"1w"}`;
	assert.equal(parseSbxInspect(real), 4);
	assert.equal(parseSbxInspect(`{"sessions":0}`), 0);
	assert.equal(parseSbxInspect(`{"sessions":[{"id":1}]}`), null, "a future shape: unknown, not a guess");
	assert.equal(parseSbxInspect(`{}`), null);
	assert.equal(parseSbxInspect("error: no such sandbox"), null);
});
