// Tiny app-server JSON-RPC driver for experiments.
// usage: [RPC_CMD=<json argv>] node rpc.mjs <log.jsonl> <steps.json>
// steps: [{call, params, as?}, {wait: ms}, {waitFor: method, timeout?}, {approve: "accept"|"decline"}, {exit: true}]
// "$name.path" strings in params are replaced with values saved via `as`.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const [logFile, stepsFile] = process.argv.slice(2);
const steps = JSON.parse(readFileSync(stepsFile, "utf8"));
const t0 = Date.now();
const log = (dir, m) => {
	const line = JSON.stringify({ ms: Date.now() - t0, wall: new Date().toTimeString().slice(0, 8), dir, ...m });
	appendFileSync(logFile, line + "\n");
	const short = m.method ?? (m.result !== undefined ? "result#" + m.id : m.error ? "error#" + m.id : "?");
	if (!/delta|tokenUsage|rateLimits|outputDelta/i.test(short)) console.log(`${Date.now() - t0}ms ${dir} ${short} ${JSON.stringify(m.params ?? m.result ?? m.error ?? "").slice(0, 300)}`);
};

// RPC_CMD: JSON argv of the proxy command, e.g. via sbx exec (default: local codex)
const cmd = process.env.RPC_CMD ? JSON.parse(process.env.RPC_CMD) : ["codex", "app-server", "proxy"];
const proc = spawn(cmd[0], cmd.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
let nextId = 1;
const pending = new Map();
const waiters = [];
const saved = {};
let lastApproval = null;
const seen = [];

// ── WebSocket over the proxy's stdio ──
let buf = Buffer.alloc(0), upgraded = false, frag = [];
let onUpgraded; const upgradedP = new Promise((r) => (onUpgraded = r));
const wsSend = (op, payload) => {
	const len = payload.length, mask = Buffer.from([1, 2, 3, 4].map(() => Math.random() * 256));
	const head = len < 126 ? Buffer.from([0x80 | op, 0x80 | len]) : len < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, len >> 8, len & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(len), 2); return b; })();
	const body = Buffer.from(payload); for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
	proc.stdin.write(Buffer.concat([head, mask, body]));
};
const onText = (l) => {
	let m;
	try { m = JSON.parse(l); } catch { console.log("RAW", l.slice(0, 200)); return; }
	log("in", m);
	if (m.id !== undefined && m.method) { lastApproval = m; }
	if (m.id !== undefined && !m.method && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
	if (m.method) { seen.push(m.method); for (const w of waiters.splice(0)) if (!w(m)) waiters.push(w); }
};
proc.stdout.on("data", (d) => {
	buf = Buffer.concat([buf, d]);
	if (!upgraded) { const i = buf.indexOf("\r\n\r\n"); if (i < 0) return; if (!buf.subarray(0, 12).toString().includes("101")) { console.log("no upgrade", buf.toString()); process.exit(1); } buf = buf.subarray(i + 4); upgraded = true; onUpgraded(); }
	for (;;) {
		if (buf.length < 2) return;
		const fin = buf[0] & 0x80, op = buf[0] & 15; let len = buf[1] & 127, off = 2;
		if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
		if (buf.length < off + len) return;
		const pl = buf.subarray(off, off + len); buf = buf.subarray(off + len);
		if (op === 9) wsSend(10, pl); else if (op === 8) { console.log("ws close"); }
		else if (op === 1 || op === 0 || op === 2) { frag.push(pl); if (fin) { onText(Buffer.concat(frag).toString()); frag = []; } }
	}
});
proc.stdin.write("GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
proc.on("exit", (c) => { console.log("proxy exit", c); process.exit(0); });

const send = (m) => { log("out", m); wsSend(1, JSON.stringify(m)); };
const call = (method, params) => new Promise((res) => { const id = nextId++; pending.set(id, res); send({ jsonrpc: "2.0", id, method, params }); });
const subst = (v) => typeof v === "string" && v.startsWith("$") ? v.slice(1).split(".").reduce((o, k) => o?.[k], saved)
	: Array.isArray(v) ? v.map(subst) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)])) : v;

await upgradedP;
const r = await call("initialize", { clientInfo: { name: "deck-experiment", version: "0" }, capabilities: { experimentalApi: true } });
send({ jsonrpc: "2.0", method: "initialized" });
saved.init = r.result;
for (const s of steps) {
	if (s.call) { const r = await call(s.call, subst(s.params ?? {})); if (s.as) saved[s.as] = r.result ?? r.error; }
	else if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
	else if (s.waitFor) await new Promise((res) => { const t = setTimeout(() => { console.log("timeout waiting", s.waitFor); res(); }, s.timeout ?? 120000); waiters.push((m) => m.method === s.waitFor ? (clearTimeout(t), res(), true) : false); });
	else if (s.approve) { if (lastApproval) send({ jsonrpc: "2.0", id: lastApproval.id, result: { decision: s.approve } }); else console.log("no approval pending"); }
	else if (s.exit) break;
}
wsSend(8, Buffer.from([3, 232])); proc.stdin.end();
setTimeout(() => process.exit(0), 1000);
