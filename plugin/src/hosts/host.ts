// Host adapters: where sessions run. A host lists its environments and runs commands in them.
// Hosts know nothing about agents, keys or windows.
import type { EnvInfo } from "../core/lifetime.ts";
import type { Proc, RunResult } from "../sys/proc.ts";

export interface HostPolicy {
	/** Stop an environment's feeds after X without a live session, so the environment can sleep. */
	idleStop: boolean;
	/** "auto": agents may set themselves up in an environment (e.g. Claude's nudge hooks). "opt-in": only if the user allows it. */
	agentSetup: "auto" | "opt-in";
}

export interface HostAdapter {
	readonly id: string;
	readonly policy: HostPolicy;
	/** The host's environments. Throws on failure, so the caller can keep the last good list. */
	list(): Promise<EnvInfo[]>;
	/** Top line on a key and first part of a window title. */
	label(env: string): string;
	/** A short command in an environment. */
	run(env: string, argv: string[], timeoutSec: number): Promise<RunResult>;
	/** A long-lived command in an environment (a feed). */
	spawn(env: string, argv: string[]): Proc;
	/** argv that runs `argv` interactively in an environment, for a terminal window. */
	interactiveArgv(env: string, argv: string[]): string[];
}
