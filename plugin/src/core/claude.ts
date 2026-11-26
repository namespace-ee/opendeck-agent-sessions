// Claude agent: parsing of the lines its watcher prints (watcher/deck-watch.sh).
import type { AgentSession, SessionState } from "./types.ts";

export type WatcherLine = { t: "snap"; at: number; sessions: AgentSession[] } | { t: "hb"; at: number };

const STATES: ReadonlySet<string> = new Set(["working", "blocked", "done", "failed", "stopped"]);

/** Parses one watcher stdout line. Returns null for anything unrecognised (never throws). */
export function parseWatcherLine(line: string): WatcherLine | null {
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
	const sessions: AgentSession[] = [];
	for (const r of o.sessions as Record<string, unknown>[]) {
		if (typeof r?.sessionId !== "string" || typeof r.id !== "string") continue;
		const state = STATES.has(r.state as string) ? (r.state as SessionState) : "working"; // unknown future state: assume busy
		sessions.push({
			id: r.id,
			sessionId: r.sessionId,
			name: typeof r.name === "string" && r.name ? r.name : r.id,
			startedAt: typeof r.startedAt === "number" ? r.startedAt : 0,
			state,
		});
	}
	return { t: "snap", at, sessions };
}
