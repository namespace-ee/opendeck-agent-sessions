// sbx host: Docker sandboxes. Spec: wrap every short call as `timeout --foreground -k 2 <t> sbx …`;
// the watcher and channels are long-lived `sbx exec -i <sandbox> …` whose liveness the controller tracks by heartbeat.
import { parseSbxInspect, parseSbxLs } from "../core/sbx.ts";
import type { Clients, EnvInfo } from "../core/lifetime.ts";
import { isDir } from "../sys/fs.ts";
import { run, spawnProc, type Proc } from "../sys/proc.ts";
import type { HostAdapter, HostPolicy } from "./host.ts";

export class SbxHost implements HostAdapter {
	readonly id = "sbx";
	readonly name = "Docker sandboxes (sbx)";
	/** Sandboxes stop 30 s after their last exec ends; agents may set themselves up. */
	readonly policy: HostPolicy = { idleStop: true };
	private readonly sbx: string;

	/** @param sbx the sbx binary (DECK_SBX overrides, e.g. a fake for tests) */
	constructor(sbx: string) {
		this.sbx = sbx;
	}

	async list(): Promise<EnvInfo[]> {
		const r = await run([this.sbx, "ls", "--format", "json"], { timeoutSec: 5, killAfterSec: 2, foreground: true });
		if (r.code !== 0) throw new Error(`sbx ls failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
		return parseSbxLs(r.stdout);
	}

	/** `sessions` of `sbx inspect`: the daemon's count of execs holding the sandbox (the deck's own included). */
	async clients(env: string): Promise<Clients> {
		const r = await run([this.sbx, "inspect", env, "--json"], { timeoutSec: 5, killAfterSec: 2, foreground: true });
		return r.code === 0 ? parseSbxInspect(r.stdout) : null;
	}

	label(env: string): string {
		return env;
	}


	spawn(env: string, argv: string[]): Proc {
		return spawnProc([this.sbx, "exec", "-i", env, ...argv]);
	}

	/** In the session's directory if it exists here: workspaces are same-path bind mounts, and `-w` with a
	 *  directory that is gone would fail and the window close at once. */
	interactiveArgv(env: string, argv: string[], cwd?: string): string[] {
		return [this.sbx, "exec", "-it", ...(isDir(cwd) ? ["-w", cwd] : []), env, ...argv];
	}
}
