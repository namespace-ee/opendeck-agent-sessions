// The environment watcher's lines (watcher/env.sh). Pure.

/** absent: not installed. down: installed, nothing to follow (e.g. no Codex daemon). up: follow it. */
export type AgentState = "absent" | "down" | "up";

export type WatcherLine =
	| { t: "agents"; states: Record<string, AgentState> }
	| { t: "snap"; agent: string; sessions: unknown }
	| { t: "hb" };

const STATES: ReadonlySet<string> = new Set(["absent", "down", "up"]);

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
		return { t: "agents", states };
	}
	return null;
}

/** The environment watcher's script: every agent's fragment, then the loop. */
export function watcherScript(fragments: string[], loop: string): string {
	return [...fragments, loop].join("\n");
}
