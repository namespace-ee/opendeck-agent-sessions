// Shared types for the pure core. Nothing in src/core does I/O.

/** `state` as reported by `claude agents --json --all`. */
export type SessionState = "working" | "blocked" | "done" | "failed" | "stopped";

/** What a key shows. `offline` = its sandbox stopped or its watcher is gone. */
export type KeyState = SessionState | "offline";

/** One background session from a watcher snapshot, tagged with its sandbox. */
export interface Session {
	sandbox: string;
	/** Short id, as `claude attach <id>` takes it. */
	id: string;
	/** Full session UUID: the stable key for slot persistence. */
	sessionId: string;
	name: string;
	/** Epoch ms. */
	startedAt: number;
	state: SessionState;
}

/** A placed key of our action, from willAppear coordinates. */
export interface KeyPos {
	context: string;
	row: number;
	column: number;
}

export const isLive = (s: KeyState): boolean => s === "working" || s === "blocked";
