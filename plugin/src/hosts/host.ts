// Host adapters: where sessions run. A host follows its environments and runs long-lived commands in them.
// Hosts know nothing about agents, keys or windows.
import type { Proc } from "../sys/proc.ts";

/** One environment as its host reports it. */
export interface EnvInfo {
	name: string;
	/** unknown: the host lost track of it (e.g. sbx's daemon restarting); treated like stopped. */
	status: "running" | "stopped" | "unknown";
}

export interface HostAdapter {
	readonly id: string;
	/** In the settings panel, where each host can be turned on and off. */
	readonly name: string;
	/** Its environments are this computer: a path on it (an overview key's folder) means something there. */
	readonly local?: boolean;
	/** Follows the host's environments: `onChange` gets the whole list once it is known, and again on every
	 *  change. `log` is for the host's own trouble (lost its source, reconnecting). Returns a function that stops it. */
	watch(onChange: (envs: EnvInfo[]) => void, log: (msg: string) => void): () => void;
	/** Top line on a key and first part of a window title. */
	label(env: string): string;
	/** Absolute directory in an environment that holds the environment watcher's scripts (env.sh, every
	 *  agent's fragment, claude-notify.cjs), copying them there first if the environment needs that. Called
	 *  before each watcher start, only for an environment last reported running. Throws on failure. */
	watcherDir(env: string): Promise<string>;
	/** A long-lived command in an environment (the watcher, a channel). */
	spawn(env: string, argv: string[]): Proc;
	/** argv that runs `argv` interactively in an environment, for a terminal window. */
	interactiveArgv(env: string, argv: string[]): string[];
	/** A short command in an environment (e.g. stopping an agent's daemon); rejects if it fails or doesn't end. */
	exec(env: string, argv: string[]): Promise<void>;
	/** Stops an environment (and everything in it), if this host can; absent: it can't (this computer). */
	stop?(env: string): Promise<void>;
}
