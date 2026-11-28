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
	/** Directory the session runs in. Sandbox workspaces are same-path bind mounts, so it names the same
	 *  directory on this computer when it is inside one. */
	cwd?: string;
}

/** `{ cwd }` if x has a non-empty string cwd, else `{}`: spread into a session or slot entry. */
export const cwdOf = (x: { cwd?: unknown }): { cwd?: string } => (typeof x.cwd === "string" && x.cwd ? { cwd: x.cwd } : {});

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
