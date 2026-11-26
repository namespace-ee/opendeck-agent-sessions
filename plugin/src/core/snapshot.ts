// Parsing of the lines a watcher prints (watcher/deck-watch) and of `sbx ls --format json`.
import type { Session, SessionState } from "./types.ts";
import type { SandboxInfo } from "./lifetime.ts";

export type WatcherLine = { t: "snap"; at: number; sessions: Session[] } | { t: "hb"; at: number };

const STATES: ReadonlySet<string> = new Set(["working", "blocked", "done", "failed", "stopped"]);

/** Parses one watcher stdout line. Returns null for anything unrecognised (never throws). */
export function parseWatcherLine(sandbox: string, line: string): WatcherLine | null {
	let v: unknown;
	try {
		v = JSON.parse(line);
	} catch {
		return null;
	}
	if (!v || typeof v !== "object") return null;
	const o = v as Record<string, unknown>;
	const at = typeof o.at === "number" ? o.at : 0;
	if (o.t === "hb") return { t: "hb", at };
	if (o.t !== "snap" || !Array.isArray(o.sessions)) return null;
	const sessions: Session[] = [];
	for (const r of o.sessions as Record<string, unknown>[]) {
		if (typeof r?.sessionId !== "string" || typeof r.id !== "string") continue;
		const state = STATES.has(r.state as string) ? (r.state as SessionState) : "working"; // unknown future state: assume busy
		sessions.push({
			sandbox,
			id: r.id,
			sessionId: r.sessionId,
			name: typeof r.name === "string" && r.name ? r.name : r.id,
			startedAt: typeof r.startedAt === "number" ? r.startedAt : 0,
			state,
		});
	}
	return { t: "snap", at, sessions };
}

/** Parses `sbx ls --format json`. Throws on malformed output so the caller can keep the last good list. */
export function parseSbxLs(json: string): SandboxInfo[] {
	const v = JSON.parse(json) as unknown;
	if (!Array.isArray(v)) throw new Error("sbx ls: expected a JSON array");
	return v
		.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof (r as { name?: unknown }).name === "string")
		.map((r) => ({
			name: r.name as string,
			status: typeof r.status === "string" ? r.status : "unknown",
			lastUsedAt: typeof r.last_used_at === "string" ? Date.parse(r.last_used_at) || 0 : 0,
		}));
}
