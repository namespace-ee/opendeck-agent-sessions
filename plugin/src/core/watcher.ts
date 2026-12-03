// The environment watcher's lines (watcher/env.sh). Pure.

/** absent: not installed. down: installed, nothing to follow (e.g. no Codex daemon). up: follow it. */
export type AgentState = "absent" | "down" | "up";

/** How an agent's harness (Claude's supervisor, Codex's daemon) is doing, for the overview keys. crashed: it went
 *  away without cleaning up while the watcher saw it; problem: it can't work as set up (not logged in). */
export type AgentHealth = "offline" | "online" | "crashed" | "problem";

export type WatcherLine =
	| { t: "agents"; states: Record<string, AgentState>; health: Record<string, AgentHealth> }
	| { t: "snap"; agent: string; sessions: unknown }
	| { t: "hb" };

const STATES: ReadonlySet<string> = new Set(["absent", "down", "up"]);
const HEALTH: ReadonlySet<string> = new Set(["offline", "online", "crashed", "problem"]);

/** Parses one line. Null for anything unrecognised (never throws). */
export function parseWatcherLine(line: string): WatcherLine | null {
	let v: unknown;
	try {
		v = JSON.parse(line);
	} catch {
		return null;
	}
	if (!v || typeof v !== "object") return null;
	const o = v as Record<string, unknown>;
	if (o.t === "hb") return { t: "hb" };
	if (o.t === "snap" && typeof o.agent === "string") return { t: "snap", agent: o.agent, sessions: o.sessions };
	if (o.t === "agents" && o.states && typeof o.states === "object") {
		const states: Record<string, AgentState> = {};
		for (const [k, s] of Object.entries(o.states as Record<string, unknown>)) if (STATES.has(s as string)) states[k] = s as AgentState;
		const health: Record<string, AgentHealth> = {};
		if (o.health && typeof o.health === "object") {
			for (const [k, h] of Object.entries(o.health as Record<string, unknown>)) if (HEALTH.has(h as string)) health[k] = h as AgentHealth;
		}
		return { t: "agents", states, health };
	}
	return null;
}
