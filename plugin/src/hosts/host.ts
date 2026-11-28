// Host adapters: where sessions run. A host lists its environments and runs long-lived commands in them.
// Hosts know nothing about agents, keys or windows.
import type { Clients, EnvInfo } from "../core/lifetime.ts";
import type { Proc } from "../sys/proc.ts";

export interface HostPolicy {
	/** Environments sleep once nothing holds them: stop the deck's execs when they are all that does (core/lifetime.ts). */
	idleStop: boolean;
}

export interface HostAdapter {
	readonly id: string;
	/** In the settings panel, where each host can be turned on and off. */
	readonly name: string;
	readonly policy: HostPolicy;
	/** The host's environments. Throws on failure, so the caller can keep the last good list. */
	list(): Promise<EnvInfo[]>;
	/** How many clients hold an environment awake, the deck's own included; null if unknown. Without
	 *  it the deck never stops watching for idleness (it can't tell whether that would let anything sleep). */
	clients?(env: string): Promise<Clients>;
	/** Top line on a key and first part of a window title. */
	label(env: string): string;
	/** A long-lived command in an environment (the watcher, a channel). */
	spawn(env: string, argv: string[]): Proc;
	/** argv that runs `argv` interactively in an environment, for a terminal window; in `cwd` (the session's
	 *  directory) if given and the host has its own working directory. */
	interactiveArgv(env: string, argv: string[], cwd?: string): string[];
}
