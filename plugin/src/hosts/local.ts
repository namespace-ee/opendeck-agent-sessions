// Local host: this computer. One environment, always running; commands run directly. On unless turned off in the
// settings panel. OpenDeck started from the desktop may not have the user's shell PATH (no ~/.local/bin, where
// Claude Code and Codex install, nor Homebrew's /opt/homebrew/bin on macOS), so every command runs with those
// directories added.
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { runOk, spawnProc, type Proc } from "../sys/proc.ts";
import type { EnvInfo, HostAdapter } from "./host.ts";

/** The one environment, and its label on keys and window titles. */
export const LOCAL_ENV = "local";

/** PATH plus the usual per-user install directories and this Node's own (Claude's file notifier runs `node`),
 *  after the existing entries so the user's own order wins. */
export function localPath(path = process.env.PATH ?? "", home = homedir(), node = process.execPath): string {
	const dirs = path.split(":").filter(Boolean);
	for (const d of [join(home, ".local/bin"), join(home, ".npm-global/bin"), join(home, "bin"), "/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", dirname(node)]) {
		if (!dirs.includes(d)) dirs.push(d);
	}
	return dirs.join(":");
}

export class LocalHost implements HostAdapter {
	readonly id = "local";
	readonly name = "This computer";
	readonly local = true;
	private readonly prefix: string[];
	private readonly watcher: string;

	/** @param watcher the plugin's own watcher/ directory: the watcher runs from it in place
	 *  @param path PATH for every command (default: localPath()) */
	constructor(watcher: string, path = localPath()) {
		this.watcher = watcher;
		this.prefix = ["env", `PATH=${path}`];
	}

	async watcherDir(): Promise<string> {
		return this.watcher;
	}

	watch(onChange: (envs: EnvInfo[]) => void): () => void {
		onChange([{ name: LOCAL_ENV, status: "running" }]);
		return () => {};
	}

	label(): string {
		return LOCAL_ENV;
	}

	spawn(_env: string, argv: string[]): Proc {
		return spawnProc([...this.prefix, ...argv]);
	}

	exec(_env: string, argv: string[]): Promise<void> {
		return runOk([...this.prefix, ...argv], { timeoutSec: 30, killAfterSec: 5 });
	}

	interactiveArgv(_env: string, argv: string[]): string[] {
		return [...this.prefix, ...argv];
	}
}
