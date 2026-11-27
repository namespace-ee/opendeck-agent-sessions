// Codex agent's pure parts: thread model (sequences as recorded against Codex 0.172), the codex-proxy.sh preamble, WebSocket codec, JSON-RPC.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CodexModel, FeedPreamble, displayName, parsePreambleLine, type PreambleLine, type ThreadInfo } from "../src/core/codex.ts";
import { OP, WsDecoder, encodeFrame, upgradeRequest } from "../src/core/wsframe.ts";
import { RpcClient } from "../src/core/jsonrpc.ts";

const MIN = 60_000;
const X = 30 * MIN;
const T0 = 1_795_698_000_000;
const thread = (id: string, p: Partial<ThreadInfo> = {}): ThreadInfo => ({ id, name: null, preview: `prompt ${id}`, createdAt: T0 / 1000, updatedAt: T0 / 1000, originator: "codex-tui", ...p });
const states = (m: CodexModel, now: number) => m.sessions(now).map((s) => `${s.id}:${s.state}`);

test("passive watcher sequence: started → active → idle → unloaded after 60 s, kept as done for X", () => {
	const m = new CodexModel(() => X);
	m.notify("thread/started", { thread: thread("t1") }, T0);
	m.notify("thread/status/changed", { threadId: "t1", status: { type: "active", activeFlags: [] } }, T0);
	assert.deepEqual(states(m, T0), ["t1:working"]);
	m.notify("thread/status/changed", { threadId: "t1", status: { type: "idle" } }, T0 + 2000);
	assert.deepEqual(states(m, T0 + 2000), ["t1:done"]);
	m.notify("thread/status/changed", { threadId: "t1", status: { type: "notLoaded" } }, T0 + 62_000);
	m.notify("thread/closed", { threadId: "t1" }, T0 + 62_000);
	assert.deepEqual(states(m, T0 + 62_000 + X - 1), ["t1:done"], "still shown within X of the unload");
	assert.deepEqual(states(m, T0 + 62_000 + X), [], "dropped at X");
});

test("approval: waitingOnApproval is blocked; declined → working → done", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("t2", { status: { type: "active", activeFlags: [] } }), T0);
	m.notify("thread/status/changed", { threadId: "t2", status: { type: "active", activeFlags: ["waitingOnApproval"] } }, T0);
	assert.deepEqual(states(m, T0), ["t2:blocked"]);
	m.notify("thread/status/changed", { threadId: "t2", status: { type: "active", activeFlags: ["waitingOnUserInput"] } }, T0);
	assert.deepEqual(states(m, T0), ["t2:blocked"]);
	m.notify("thread/status/changed", { threadId: "t2", status: { type: "active", activeFlags: [] } }, T0);
	m.notify("thread/status/changed", { threadId: "t2", status: { type: "idle" } }, T0);
	assert.deepEqual(states(m, T0), ["t2:done"]);
});

test("failed turn and systemError show failed; a new turn clears it", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("t3", { status: { type: "active", activeFlags: [] } }), T0);
	m.notify("turn/completed", { threadId: "t3", turn: { status: "failed" } }, T0);
	m.notify("thread/status/changed", { threadId: "t3", status: { type: "idle" } }, T0);
	assert.deepEqual(states(m, T0), ["t3:failed"]);
	m.notify("turn/started", { threadId: "t3", turn: { status: "inProgress" } }, T0);
	m.notify("turn/completed", { threadId: "t3", turn: { status: "completed" } }, T0);
	assert.deepEqual(states(m, T0), ["t3:done"]);
	m.notify("thread/status/changed", { threadId: "t3", status: { type: "systemError" } }, T0);
	assert.deepEqual(states(m, T0), ["t3:failed"]);
});

test("reload through codex resume: a status event for an unknown id asks for a read", () => {
	const m = new CodexModel(() => X);
	assert.deepEqual(m.notify("thread/status/changed", { threadId: "t4", status: { type: "idle" } }, T0), ["t4"]);
	m.upsert(thread("t4", { status: { type: "idle" }, name: "Write about bridges" }), T0);
	assert.deepEqual(m.sessions(T0).map((s) => [s.id, s.name, s.state]), [["t4", "Write about bridges", "done"]]);
});

test("subagents and ephemeral threads get no session and are not read again", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("sub", { parentThreadId: "t1" }), T0);
	m.upsert(thread("eph", { ephemeral: true }), T0);
	assert.deepEqual(m.sessions(T0), []);
	assert.deepEqual(m.notify("thread/status/changed", { threadId: "sub", status: { type: "idle" } }, T0), []);
	assert.deepEqual(m.reconcile(["sub", "eph"], T0), []);
});

test("reconcile: a loaded thread the model missed is read; one that vanished counts as unloaded", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("a", { status: { type: "idle" } }), T0);
	assert.deepEqual(m.reconcile(["a", "b"], T0), ["b"]);
	assert.deepEqual(m.reconcile([], T0 + 1000), []);
	assert.deepEqual(states(m, T0 + 1000 + X - 1), ["a:done"]);
	assert.deepEqual(states(m, T0 + 1000 + X), []);
});

test("unloaded while a turn was running (daemon went away): stopped", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("t5", { status: { type: "active", activeFlags: [] } }), T0);
	m.reconcile([], T0 + 1000);
	assert.deepEqual(states(m, T0 + 1000), ["t5:stopped"]);
});

test("archive and delete remove a thread at once; names follow thread/name/updated", () => {
	const m = new CodexModel(() => X);
	m.upsert(thread("a", { status: { type: "idle" } }), T0);
	m.upsert(thread("b", { status: { type: "idle" } }), T0);
	m.notify("thread/name/updated", { threadId: "b", threadName: "Lighthouses" }, T0);
	m.notify("thread/archived", { threadId: "a" }, T0);
	assert.deepEqual(m.sessions(T0).map((s) => s.name), ["Lighthouses"]);
	m.notify("thread/deleted", { threadId: "b" }, T0);
	assert.deepEqual(m.sessions(T0), []);
});

test("rebuild after a restart: recent unloaded TUI threads come back as done for the rest of X", () => {
	const m = new CodexModel(() => X);
	const now = T0 + 10 * MIN;
	m.seedRecent(
		[
			thread("recent", { status: { type: "notLoaded" }, updatedAt: (now - 5 * MIN) / 1000 }),
			thread("old", { status: { type: "notLoaded" }, updatedAt: (now - X - 1000) / 1000 }),
			thread("api", { status: { type: "notLoaded" }, updatedAt: now / 1000, originator: "deck-experiment" }),
			thread("loaded", { status: { type: "idle" }, updatedAt: now / 1000 }),
		],
		now,
	);
	assert.deepEqual(states(m, now), ["recent:done"]);
	assert.deepEqual(states(m, now + 25 * MIN), [], "its X counts from its last update");
});

test("display name: name, else first line of the prompt (shortened), else short id", () => {
	assert.equal(displayName({ id: "x", name: "  Named  " }), "Named");
	assert.equal(displayName({ id: "x", preview: "fix the tests\nand more" }), "fix the tests");
	assert.equal(displayName({ id: "x", preview: "a".repeat(80) }).length, 60);
	assert.equal(displayName({ id: "0123456789", preview: "" }), "01234567");
});

// ── WebSocket codec ──

const serverFrame = (op: number, payload: Buffer, fin = true): Buffer => {
	const len = payload.length;
	const head = len < 126 ? Buffer.from([(fin ? 0x80 : 0) | op, len]) : Buffer.from([(fin ? 0x80 : 0) | op, 126, len >> 8, len & 255]);
	return Buffer.concat([head, payload]);
};

test("ws: upgrade, then frames in any chunking; fragments joined; ping surfaced", () => {
	const d = new WsDecoder();
	const resp = Buffer.from("HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\n\r\n");
	const big = Buffer.from(JSON.stringify({ x: "y".repeat(300) }));
	const bytes = Buffer.concat([resp, serverFrame(OP.text, Buffer.from('{"a":1}')), serverFrame(OP.text, big.subarray(0, 100), false), serverFrame(OP.cont, big.subarray(100)), serverFrame(OP.ping, Buffer.from("p"))]);
	const events = [];
	for (let i = 0; i < bytes.length; i += 7) events.push(...d.push(bytes.subarray(i, i + 7)));
	assert.deepEqual(events.map((e) => e.t), ["open", "text", "text", "ping"]);
	assert.equal((events[1] as { data: string }).data, '{"a":1}');
	assert.equal((events[2] as { data: string }).data, big.toString());
});

test("ws: a refused upgrade is an error; client frames are masked with 16- and 64-bit lengths", () => {
	assert.deepEqual(new WsDecoder().push(Buffer.from("HTTP/1.1 404 Not Found\r\n\r\n")).map((e) => e.t), ["error"]);
	const mask = Buffer.from([1, 2, 3, 4]);
	for (const n of [5, 300, 70_000]) {
		const f = encodeFrame(OP.text, Buffer.alloc(n, 0x61), mask);
		assert.equal(f[0], 0x81);
		assert.ok(f[1] & 0x80, "masked");
		const off = n < 126 ? 2 : n < 65536 ? 4 : 10;
		assert.equal(f.length, off + 4 + n);
		assert.equal(f[off + 4] ^ mask[0], 0x61, "payload xor mask");
	}
	assert.match(upgradeRequest("k=="), /^GET \/ HTTP\/1\.1\r\n[\s\S]*Sec-WebSocket-Key: k==\r\n[\s\S]*\r\n\r\n$/);
});

// ── codex-proxy.sh preamble ──

test("preamble: wait/error lines in any chunking, then ready; the proxy's bytes after it pass through untouched", () => {
	const p = new FeedPreamble();
	const resp = "HTTP/1.1 101 Switching Protocols\r\n\r\n";
	const bytes = Buffer.from(`deck-wait none\ndeck-wait down\ndeck-error boom\nstray\ndeck-ready\n${resp}`);
	const lines: PreambleLine[] = [];
	let rest = Buffer.alloc(0);
	for (let i = 0; i < bytes.length; i += 5) {
		const r = p.push(bytes.subarray(i, i + 5));
		lines.push(...r.lines);
		if (r.rest) rest = Buffer.concat([rest, r.rest]);
	}
	assert.deepEqual(lines, [
		{ t: "wait", why: "none" },
		{ t: "wait", why: "down" },
		{ t: "error", msg: "boom" },
		{ t: "other", line: "stray" },
		{ t: "ready" },
	]);
	assert.equal(rest.toString(), resp, "bytes after ready, also those in the ready line's chunk");
	assert.deepEqual(p.push(Buffer.from("deck-wait none\n")), { lines: [], rest: Buffer.from("deck-wait none\n") }, "after ready nothing is parsed");
});

test("preamble: nothing before a complete line; ready with nothing after it gives an empty rest", () => {
	const p = new FeedPreamble();
	assert.deepEqual(p.push(Buffer.from("deck-rea")), { lines: [] });
	const r = p.push(Buffer.from("dy\n"));
	assert.deepEqual(r.lines, [{ t: "ready" }]);
	assert.equal(r.rest?.length, 0);
	assert.deepEqual(parsePreambleLine("deck-wait"), { t: "wait", why: "" });
});

// ── JSON-RPC ──

test("rpc: results and errors settle by id; notifications and server requests are passed on", async () => {
	const sent: Record<string, unknown>[] = [];
	const rpc = new RpcClient((t) => sent.push(JSON.parse(t)));
	const a = rpc.request("thread/loaded/list");
	const b = rpc.request("thread/read", { threadId: "x" });
	assert.deepEqual(sent.map((m) => [m.id, m.method]), [[1, "thread/loaded/list"], [2, "thread/read"]]);
	rpc.handle(JSON.stringify({ id: 2, error: { code: -32600, message: "no such thread" } }));
	rpc.handle(JSON.stringify({ id: 1, result: { data: ["t1"] } }));
	assert.deepEqual(await a, { data: ["t1"] });
	await assert.rejects(b, /no such thread/);
	assert.deepEqual(rpc.handle(JSON.stringify({ method: "thread/closed", params: { threadId: "t" } })), { t: "notification", method: "thread/closed", params: { threadId: "t" } });
	assert.equal(rpc.handle(JSON.stringify({ id: 0, method: "item/commandExecution/requestApproval", params: {} })).t, "request");
	assert.equal(rpc.handle("not json").t, "invalid");
	const c = rpc.request("x");
	rpc.failAll("gone");
	await assert.rejects(c, /gone/);
});
