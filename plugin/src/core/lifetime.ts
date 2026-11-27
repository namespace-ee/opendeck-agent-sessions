// Environment lifetime: when the deck watches an environment (spec: "Sandbox lifetime").
// The deck's execs (its watcher, and channels) are clients of the environment, and a sandbox only sleeps once
// it has no clients.
//   1. Never wake an environment: only start a watcher in one its host just reported running.
//   2. Watch every running environment that something else holds too: watching it then costs nothing.
//   3. Be the reason an environment stays up only while one of its sessions is live (working/blocked)
//      and for X after that. Background sessions are not clients: if everyone left while an agent
//      works, the deck's execs are what keeps it alive.
// One decision per environment; its execs start and stop together.

/** One environment as its host adapter lists it. */
export interface EnvInfo {
	name: string;
	status: "running" | "stopped" | string;
	/** Last use as the host reports it (sbx: `last_used_at`, moved by every new exec), epoch ms. */
	lastUsedAt: number;
}

export interface EnvLife {
	/** Last time a live session was seen, or when watching started (epoch ms). */
	lastLiveAt: number;
	/** When we stopped watching for idleness; null if we didn't. */
	idleStoppedAt: number | null;
	/** Seen running well after an idle stop with no other client: this environment doesn't sleep (e.g. a
	 *  detached sandbox). Idle stops are off until it has been seen stopped. */
	staysUp: boolean;
}

export const newLife = (now: number): EnvLife => ({ lastLiveAt: now, idleStoppedAt: null, staysUp: false });

export interface LifetimeConfig {
	/** X: idle stop after this long with no live session (ms). */
	idleMs: number;
	/** Host policy: false = never stop for idleness (nothing to let sleep). */
	idleStop: boolean;
	/** After an idle stop, a sandbox with no client stops on its own within this long (sbx: 30 s + a list round). */
	sleepGraceMs: number;
}

/** Clients holding the environment (sbx: `sessions` of `sbx inspect`), ours included. null: unknown. */
export type Clients = number | null;

export interface Decision {
	/** watch: the watcher should run (start it if missing). idle: nothing should run (stop it all).
	 *  hold: not running: start nothing (an exec would wake it), stop nothing (execs end with it, and a
	 *  status that flickers to stopped must not blind the deck). ask: call again with `clients`. */
	action: "watch" | "idle" | "hold" | "ask";
	life: EnvLife;
	/** Why, when the decision is one worth logging. */
	note?: string;
}

/**
 * @param ours    the deck's own execs running in this environment (each is one client)
 * @param clients undefined: not asked yet; the result is "ask" if the decision needs it
 */
export function decide(env: EnvInfo, life: EnvLife, now: number, ours: number, clients: Clients | undefined, cfg: LifetimeConfig): Decision {
	if (env.status !== "running") {
		// Running again later means someone started it: watch it then.
		return { action: "hold", life: newLife(now) };
	}
	const watch = (note?: string, l: Partial<EnvLife> = {}): Decision => ({ action: "watch", life: { ...life, ...l }, note });
	const others = clients == null ? null : Math.max(0, clients - ours);

	if (ours > 0) {
		if (!cfg.idleStop || now - life.lastLiveAt < cfg.idleMs || life.staysUp) return watch();
		if (clients === undefined) return { action: "ask", life };
		if (others === null) return watch("kept past X: client count unknown");
		if (others > 0) return watch(`kept past X: ${others} other client(s)`);
		return { action: "idle", life: { ...life, idleStoppedAt: now }, note: `idle stop: no other client (${clients} = ours)` };
	}

	// Nothing running. Not idle-stopped by us: first sight, or the watcher ended on its own (the controller backs off).
	const restart = { lastLiveAt: now, idleStoppedAt: null };
	if (life.idleStoppedAt === null) return watch(undefined, restart);
	if (env.lastUsedAt > life.idleStoppedAt) return watch("re-armed: used since the idle stop", restart);
	if (clients === undefined) return { action: "ask", life };
	if (others !== null && others > 0) return watch(`re-armed: ${others} other client(s)`, restart);
	if (now - life.idleStoppedAt >= cfg.sleepGraceMs) {
		return watch("re-armed: still running after the idle stop, so it doesn't sleep; no more idle stops until it stops", { ...restart, staysUp: true });
	}
	return { action: "idle", life };
}
