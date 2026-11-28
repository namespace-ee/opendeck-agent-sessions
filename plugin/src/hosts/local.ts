// Local host: this computer. One environment, always running; commands run directly. On unless turned off in the
// settings panel. Nothing here sleeps, so
// the deck never stops watching it for idleness. OpenDeck started from the desktop may not have the user's shell
// PATH (no ~/.local/bin, where Claude Code and Codex install), so every command runs with those directories added.
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { EnvInfo } from "../core/lifetime.ts";
import { spawnProc, type Proc } from "../sys/proc.ts";
import type { HostAdapter, HostPolicy } from "./host.ts";

/** The one environment, and its label on keys and window titles. */
export const LOCAL_ENV = "local";

/** PATH plus the usual per-user install directories and this Node's own (Claude's file notifier runs `node`),
 *  after the existing entries so the user's own order wins. */
export function localPath(path = process.env.PATH ?? "", home = homedir(), node = process.execPath): string {
	const dirs = path.split(":").filter(Boolean);
	for (const d of [join(home, ".local/bin"), join(home, ".npm-global/bin"), join(home, "bin"), "/usr/local/bin", "/usr/bin", "/bin", dirname(node)]) {
		if (!dirs.includes(d)) dirs.push(d);
	}
	return dirs.join(":");
}

export class LocalHost implements HostAdapter {
	readonly id = "local";
	readonly name = "This computer";
	readonly policy: HostPolicy = { idleStop: false };
	private readonly prefix: string[];
	private readonly scripts: string;

	/** @param scripts the plugin's own scripts/ directory: the watcher runs from it in place
	 *  @param path PATH for every command (default: localPath()) */
	constructor(scripts: string, path = localPath()) {
		this.scripts = scripts;
		this.prefix = ["env", `PATH=${path}`];
	}

	async watcherDir(): Promise<string> {
		return this.scripts;
	}

	async list(): Promise<EnvInfo[]> {
		return [{ name: LOCAL_ENV, status: "running", lastUsedAt: 0 }];
	}

	label(): string {
		return LOCAL_ENV;
	}

	spawn(_env: string, argv: string[]): Proc {
		return spawnProc([...this.prefix, ...argv]);
	}

	interactiveArgv(_env: string, argv: string[]): string[] {
		return [...this.prefix, ...argv];
	}
}
