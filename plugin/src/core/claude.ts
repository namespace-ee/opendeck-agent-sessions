// Claude agent: its sessions as the environment watcher reports them (watcher/claude.sh). Pure.
import type { AgentSession, SessionState } from "./types.ts";

const STATES: ReadonlySet<string> = new Set(["working", "blocked", "done", "failed", "stopped"]);

/** `sessions` of a Claude snapshot line. Skips malformed rows (never throws). */
export function parseClaudeSessions(raw: unknown): AgentSession[] {
	if (!Array.isArray(raw)) return [];
	const sessions: AgentSession[] = [];
	for (const r of raw as Record<string, unknown>[]) {
		if (typeof r?.sessionId !== "string" || typeof r.id !== "string") continue;
		const state = STATES.has(r.state as string) ? (r.state as SessionState) : "working"; // unknown future state: assume busy
		sessions.push({
			id: r.id,
			sessionId: r.sessionId,
			name: typeof r.name === "string" && r.name ? r.name : r.id,
			startedAt: typeof r.startedAt === "number" ? r.startedAt : 0,
			state,
			...(typeof r.cwd === "string" && r.cwd ? { cwd: r.cwd } : {}),
		});
	}
	return sessions;
}
