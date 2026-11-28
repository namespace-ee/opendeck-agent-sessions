// sbx host: Docker sandboxes. Spec: wrap every short call as `timeout --foreground -k 2 <t> sbx …`;
// the watcher and channels are long-lived `sbx exec -i <sandbox> …` whose liveness the controller tracks by heartbeat.
import { parseSbxInspect, parseSbxLs } from "../core/sbx.ts";
import type { Clients, EnvInfo } from "../core/lifetime.ts";
import { run, runBytes, spawnProc, type Proc } from "../sys/proc.ts";
import type { HostAdapter, HostPolicy } from "./host.ts";

/** Where the watcher's scripts live in a sandbox, relative to its $HOME. */
export const SANDBOX_WATCHER_DIR = ".local/share/opendeck-agent-sessions/watcher";

export class SbxHost implements HostAdapter {
	readonly id = "sbx";
	readonly name = "Docker sandboxes (sbx)";
	/** Sandboxes stop 30 s after their last exec ends; agents may set themselves up. */
	readonly policy: HostPolicy = { idleStop: true };
	private readonly sbx: string;
	private readonly watcher: string;

	/** @param sbx the sbx binary (DECK_SBX overrides, e.g. a fake for tests)
	 *  @param watcher the plugin's own watcher/ directory, copied into each sandbox */
	constructor(sbx: string, watcher: string) {
		this.sbx = sbx;
		this.watcher = watcher;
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

	/** Copies the plugin's watcher/ to ~/.local/share/opendeck-agent-sessions/watcher/ in the sandbox, every time (it's a few
	 *  KB): `printenv HOME`, then a tar stream made here into `tar -x` there. Plain commands, no shell code in
	 *  argv. tar replaces each file (unlink, create), so a watcher still running keeps the files it has open. */
	async watcherDir(env: string): Promise<string> {
		const short = { timeoutSec: 10, killAfterSec: 2, foreground: true };
		const h = await run([this.sbx, "exec", env, "printenv", "HOME"], short);
		const home = h.stdout.trim();
		if (h.code !== 0 || !home.startsWith("/")) throw new Error(`sbx exec ${env} printenv HOME failed (${h.code}): ${h.stderr.trim().slice(0, 200)}`);
		const tar = await runBytes(["tar", "-cf", "-", "-C", this.watcher, `--transform=s,^\\.,${SANDBOX_WATCHER_DIR},`, "."], short);
		if (tar.code !== 0) throw new Error(`tar of ${this.watcher} failed (${tar.code}): ${tar.stderr.trim().slice(0, 200)}`);
		const x = await run([this.sbx, "exec", "-i", env, "tar", "-xf", "-", "--no-same-owner", "-C", home], { ...short, input: tar.stdout });
		if (x.code !== 0) throw new Error(`copying the watcher into ${env} failed (${x.code}): ${x.stderr.trim().slice(0, 200)}`);
		return `${home}/${SANDBOX_WATCHER_DIR}`;
	}


	spawn(env: string, argv: string[]): Proc {
		return spawnProc([this.sbx, "exec", "-i", env, ...argv]);
	}

	interactiveArgv(env: string, argv: string[]): string[] {
		return [this.sbx, "exec", "-it", env, ...argv];
	}
}
