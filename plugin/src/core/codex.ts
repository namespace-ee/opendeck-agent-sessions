// Codex agent: thread model fed by the app-server daemon (thread/read, thread/list and broadcast notifications).
// Pure: every input carries `now`.
//
// Facts it relies on (experiments against Codex 0.172):
// - Status notifications for every thread reach every connected client; no subscription needed.
// - A finished thread is unloaded 60 s after its last client leaves (status → notLoaded, then thread/closed),
//   so the model keeps it as done/failed for `retainMs` (the deck's timeout X) to behave like Claude's sessions.
// - A reload through `codex resume` sends thread/status/changed but no thread/started: unknown ids are read.
import type { AgentSession, SessionState } from "./types.ts";

export type ThreadStatus = { type: "notLoaded" | "idle" | "systemError" } | { type: "active"; activeFlags: string[] } | { type: string };

/** The fields we use of the app-server's Thread object. Timestamps in seconds. */
export interface ThreadInfo {
	id: string;
	name?: string | null;
	preview?: string;
	createdAt?: number;
	updatedAt?: number;
	status?: ThreadStatus;
	parentThreadId?: string | null;
	ephemeral?: boolean;
	originator?: string | null;
}

interface Tracked {
	id: string;
	name: string;
	createdAtMs: number;
	/** Last status while loaded (never notLoaded). */
	status: ThreadStatus;
	lastTurnFailed: boolean;
	/** When the daemon unloaded it; null while loaded. */
	closedAt: number | null;
}

/** TUI sessions only on rebuild: `codex exec` and API threads are not sessions you attach to. */
const REBUILD_ORIGINATOR = "codex-tui";

const shown = (t: ThreadInfo): boolean => !t.parentThreadId && !t.ephemeral; // subagents and throwaway threads: no key

export function displayName(t: ThreadInfo): string {
	const name = t.name?.trim();
	if (name) return name;
	const first = (t.preview ?? "").trim().split("\n")[0].trim();
	if (first) return first.length > 60 ? first.slice(0, 59) + "…" : first;
	return t.id.slice(0, 8);
}

function mapState(t: Tracked): SessionState {
	const s = t.status;
	if (s.type === "active") {
		const flags = (s as { activeFlags?: string[] }).activeFlags ?? [];
		if (t.closedAt !== null) return "stopped"; // unloaded mid-turn: the daemon went away
		return flags.includes("waitingOnApproval") || flags.includes("waitingOnUserInput") ? "blocked" : "working";
	}
	if (s.type === "idle") return t.lastTurnFailed ? "failed" : "done";
	if (s.type === "systemError") return "failed";
	return "working"; // unknown future status: assume busy, as for Claude
}

export class CodexModel {
	private threads = new Map<string, Tracked>();
	/** Subagent/ephemeral ids: not shown, and not worth reading again on every status event. */
	private ignored = new Set<string>();
	private readonly retainMs: () => number;

	constructor(retainMs: () => number) {
		this.retainMs = retainMs;
	}

	/** A thread as the server describes it (thread/read, thread/started). */
	upsert(t: ThreadInfo, now: number): void {
		if (!shown(t)) {
			this.threads.delete(t.id);
			this.ignored.add(t.id);
			return;
		}
		const prev = this.threads.get(t.id);
		const tracked: Tracked = {
			id: t.id,
			name: displayName(t),
			createdAtMs: (t.createdAt ?? 0) * 1000,
			status: prev?.status ?? { type: "idle" },
			lastTurnFailed: prev?.lastTurnFailed ?? false,
			closedAt: prev?.closedAt ?? null,
		};
		this.threads.set(t.id, tracked);
		if (t.status) this.applyStatus(tracked, t.status, now);
	}

	/** After a feed (re)start: recently updated TUI threads the daemon has already unloaded, kept as done for
	 *  what is left of their retention. Threads already tracked are left alone. */
	seedRecent(list: ThreadInfo[], now: number): void {
		for (const t of list) {
			if (this.threads.has(t.id) || !shown(t) || t.originator !== REBUILD_ORIGINATOR) continue;
			if (t.status && t.status.type !== "notLoaded") continue; // loaded ones come from thread/loaded/list
			const updated = (t.updatedAt ?? 0) * 1000;
			if (now - updated >= this.retainMs()) continue;
			this.threads.set(t.id, { id: t.id, name: displayName(t), createdAtMs: (t.createdAt ?? 0) * 1000, status: { type: "idle" }, lastTurnFailed: false, closedAt: updated });
		}
	}

	/** One broadcast notification. Returns thread ids to read (then `upsert` them). */
	notify(method: string, params: unknown, now: number): string[] {
		const p = (params ?? {}) as Record<string, unknown>;
		const id = typeof p.threadId === "string" ? p.threadId : undefined;
		const t = id ? this.threads.get(id) : undefined;
		switch (method) {
			case "thread/started":
				if (p.thread && typeof (p.thread as ThreadInfo).id === "string") this.upsert(p.thread as ThreadInfo, now);
				return [];
			case "thread/status/changed":
				if (!id || this.ignored.has(id)) return [];
				if (!t) return [id];
				this.applyStatus(t, p.status as ThreadStatus, now);
				return [];
			case "thread/closed":
				if (t && t.closedAt === null) t.closedAt = now;
				return [];
			case "thread/name/updated":
				if (t && typeof p.threadName === "string" && p.threadName.trim()) t.name = p.threadName.trim();
				return [];
			case "thread/archived":
			case "thread/deleted":
				if (id) this.threads.delete(id);
				return [];
			case "turn/started":
				if (t) t.lastTurnFailed = false;
				return [];
			case "turn/completed":
				if (t) t.lastTurnFailed = (p.turn as { status?: string } | undefined)?.status === "failed";
				return [];
			default:
				return [];
		}
	}

	/** The daemon's loaded thread ids (periodic check, catches missed events). Returns ids to read. */
	reconcile(loaded: string[], now: number): string[] {
		const set = new Set(loaded);
		for (const t of this.threads.values()) if (t.closedAt === null && !set.has(t.id)) t.closedAt = now;
		return loaded.filter((id) => !this.ignored.has(id) && (!this.threads.has(id) || this.threads.get(id)!.closedAt !== null));
	}

	/** Current sessions, oldest first; drops unloaded threads past their retention. */
	sessions(now: number): AgentSession[] {
		const out: AgentSession[] = [];
		for (const [id, t] of this.threads) {
			if (t.closedAt !== null && now - t.closedAt >= this.retainMs()) {
				this.threads.delete(id);
				continue;
			}
			out.push({ id, sessionId: id, name: t.name, startedAt: t.createdAtMs, state: mapState(t) });
		}
		return out.sort((a, b) => a.startedAt - b.startedAt || a.sessionId.localeCompare(b.sessionId));
	}

	private applyStatus(t: Tracked, s: ThreadStatus | undefined, now: number): void {
		if (!s || typeof s.type !== "string") return;
		if (s.type === "notLoaded") {
			if (t.closedAt === null) t.closedAt = now;
			return;
		}
		t.status = s;
		t.closedAt = null; // loaded (again)
	}
}

/** One line watcher/codex-proxy.sh prints before the proxy takes over its stdout. */
export type PreambleLine = { t: "wait"; why: string } | { t: "ready" } | { t: "error"; msg: string } | { t: "other"; line: string };

export function parsePreambleLine(line: string): PreambleLine {
	if (line === "deck-ready") return { t: "ready" };
	const m = /^deck-(wait|error) ?(.*)$/.exec(line);
	if (m) return m[1] === "wait" ? { t: "wait", why: m[2] } : { t: "error", msg: m[2] };
	return { t: "other", line };
}

/** Splits the script's line preamble from the proxy's bytes, which follow `deck-ready`. Pure: bytes in. */
export class FeedPreamble {
	private buf = Buffer.alloc(0);
	private done = false;

	/** Lines this chunk completed. Once `ready` is among them, `rest` holds the bytes after it (the proxy's),
	 *  and every later chunk is passed through as `rest`. */
	push(chunk: Uint8Array): { lines: PreambleLine[]; rest?: Buffer } {
		if (this.done) return { lines: [], rest: Buffer.from(chunk) };
		this.buf = Buffer.concat([this.buf, chunk]);
		const lines: PreambleLine[] = [];
		for (let nl = this.buf.indexOf(10); nl >= 0; nl = this.buf.indexOf(10)) {
			const l = parsePreambleLine(this.buf.subarray(0, nl).toString("utf8").replace(/\r$/, ""));
			this.buf = this.buf.subarray(nl + 1);
			lines.push(l);
			if (l.t === "ready") {
				this.done = true;
				const rest = this.buf;
				this.buf = Buffer.alloc(0);
				return { lines, rest };
			}
		}
		return { lines };
	}
}
