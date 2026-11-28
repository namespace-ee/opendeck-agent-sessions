// Shared types for the pure core. Nothing in src/core does I/O.

/** A session's state as the deck shows it. Each agent adapter maps its agent's own states onto these. */
export type SessionState = "working" | "blocked" | "done" | "failed" | "stopped";

/** What a key shows. `offline` = its agent can't be followed (environment stopped, watcher or channel gone). */
export type KeyState = SessionState | "offline";

/** One session as an agent adapter reports it. */
export interface AgentSession {
	/** What the agent's attach command takes. */
	id: string;
	/** Stable UUID: the key for slot persistence. */
	sessionId: string;
	name: string;
	/** Epoch ms. */
	startedAt: number;
	state: SessionState;
	/** Directory the session runs in, in its environment; the attach runs there too. */
	cwd?: string;
}

/** Where a session runs: a host adapter, one of its environments, and the agent adapter that reports it. */
export interface Origin {
	host: string;
	env: string;
	agent: string;
}

/** A session tagged with its origin (the controller adds the tags). */
export interface Session extends AgentSession, Origin {}

/** One agent in one environment of one host. */
export const originKey = (o: Origin): string => `${o.host}/${o.env}/${o.agent}`;

/** A placed key of our action, from willAppear coordinates. */
export interface KeyPos {
	context: string;
	row: number;
	column: number;
}

export const isLive = (s: KeyState): boolean => s === "working" || s === "blocked";
