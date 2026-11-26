// Per-sandbox watcher lifecycle (spec: "Sandbox lifetime").
// The watcher's exec is also the keep-alive: hold the sandbox while a session is live,
// let go after X without one, re-arm when someone uses the sandbox again.

export interface SandboxInfo {
	name: string;
	status: "running" | "stopped" | string;
	/** `last_used_at` from `sbx ls`, epoch ms. */
	lastUsedAt: number;
}

export interface WatcherState {
	running: boolean;
	/** Last time the watcher saw a working/blocked session, or when it started (epoch ms). */
	lastLiveAt: number;
	/** Set when WE stopped it for idleness: epoch ms after its exec ended. */
	idleStoppedAt: number | null;
	/** Set when its exec ended on its own (sandbox stopped / error): epoch ms. */
	exitedAt: number | null;
}

export type WatcherAction = "start" | "stop" | "none";

export interface LifetimeConfig {
	/** Idle stop after this long with no live session (ms). */
	idleMs: number;
	/** Don't restart a watcher that just exited on its own sooner than this (ms). */
	restartBackoffMs: number;
}

export function decide(sb: SandboxInfo, w: WatcherState | undefined, now: number, cfg: LifetimeConfig): WatcherAction {
	if (w?.running) {
		return now - w.lastLiveAt >= cfg.idleMs ? "stop" : "none";
	}
	// Only ever exec into a sandbox `sbx ls` just reported running: `sbx exec` would start a stopped one.
	if (sb.status !== "running") return "none";
	if (!w) return "start"; // first sight (plugin start or newly started sandbox)
	if (w.idleStoppedAt !== null) return sb.lastUsedAt > w.idleStoppedAt ? "start" : "none"; // re-arm on use
	if (w.exitedAt !== null && now - w.exitedAt < cfg.restartBackoffMs) return "none";
	return "start";
}

/** Fold a watcher snapshot into its state: any live session refreshes lastLiveAt. */
export function noteSnapshot(w: WatcherState, anyLive: boolean, now: number): WatcherState {
	return anyLive ? { ...w, lastLiveAt: now } : w;
}
