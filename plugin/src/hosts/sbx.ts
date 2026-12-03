// sbx host: Docker sandboxes. The sandbox list comes from one long-lived `sbx events`; short calls are time-limited
// (`run`); the watcher and channels are long-lived `sbx exec -i <sandbox> …` whose
// liveness the controller tracks by heartbeat.
import { createInterface } from "node:readline";
import { SbxLifecycle } from "../core/sbx.ts";
import { run, runBytes, runOk, spawnProc, tiedArgv, type Proc } from "../sys/proc.ts";
import type { EnvInfo, HostAdapter } from "./host.ts";

/** Where the watcher's scripts live in a sandbox, relative to its $HOME. */
export const SANDBOX_WATCHER_DIR = ".local/share/opendeck-agent-sessions/watcher";
export const RECONNECT_MS = 5_000;

/** tar of the watcher dir with its paths moved under SANDBOX_WATCHER_DIR. GNU tar renames with --transform; macOS's
 *  bsdtar with -s, and without COPYFILE_DISABLE adds AppleDouble (._*) files and macOS-only headers. */
export function tarWatcher(dir: string, platform = process.platform): string[] {
	return platform === "darwin"
		? ["env", "COPYFILE_DISABLE=1", "tar", "--no-xattrs", "-cf", "-", "-C", dir, "-s", `,^\\.,${SANDBOX_WATCHER_DIR},`, "."]
		: ["tar", "-cf", "-", "-C", dir, `--transform=s,^\\.,${SANDBOX_WATCHER_DIR},`, "."];
}

export class SbxHost implements HostAdapter {
	readonly id = "sbx";
	readonly name = "Docker sandboxes (sbx)";
	private readonly sbx: string;
	private readonly watcher: string;

	/** @param sbx the sbx binary (DECK_SBX overrides, e.g. a fake for tests)
	 *  @param watcher the plugin's own watcher/ directory, copied into each sandbox */
	constructor(sbx: string, watcher: string) {
		this.sbx = sbx;
		this.watcher = watcher;
	}

	/** The stream ends when the daemon restarts (exit 0) or isn't there; the next one's snapshot covers the gap.
	 *  Until then every sandbox is unknown: an exec on a stale "running" would wake a stopped one. */
	watch(onChange: (envs: EnvInfo[]) => void, log: (msg: string) => void): () => void {
		let proc: Proc | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let stopped = false;
		let lastEnd = "";
		let last: EnvInfo[] = [];
		const connect = () => {
			// It never reads stdin, so unlike an exec it can't tell we died: tiedArgv ends it for us.
			const p = spawnProc(tiedArgv([this.sbx, "events", "--json", "sandbox.lifecycle"]));
			const feed = new SbxLifecycle();
			proc = p;
			createInterface({ input: p.stdout }).on("line", (line) => {
				if (stopped || proc !== p) return; // buffered after stop()
				const envs = feed.line(line);
				if (!envs) return;
				lastEnd = "";
				last = envs;
				onChange(envs);
			});
			p.onExit((code) => {
				if (stopped) return;
				const end = `sbx events ended (${code}), reconnecting every ${RECONNECT_MS / 1000} s`;
				if (end !== lastEnd) log(end);
				lastEnd = end;
				if (last.some((e) => e.status !== "unknown")) {
					last = last.map((e) => ({ ...e, status: "unknown" }));
					onChange(last);
				}
				timer = setTimeout(connect, RECONNECT_MS);
				timer.unref?.();
			});
		};
		connect();
		return () => {
			stopped = true;
			clearTimeout(timer);
			proc?.stop();
		};
	}

	label(env: string): string {
		return env;
	}

	/** Copies the plugin's watcher/ to ~/.local/share/opendeck-agent-sessions/watcher/ in the sandbox, every time (it's a few
	 *  KB): `printenv HOME`, then a tar stream made here into `tar -x` there. Plain commands, no shell code in
	 *  argv. tar replaces each file (unlink, create), so a watcher still running keeps the files it has open. */
	async watcherDir(env: string): Promise<string> {
		const short = { timeoutSec: 10, killAfterSec: 2 };
		const h = await run([this.sbx, "exec", env, "printenv", "HOME"], short);
		const home = h.stdout.trim();
		if (h.code !== 0 || !home.startsWith("/")) throw new Error(`sbx exec ${env} printenv HOME failed (${h.code}): ${h.stderr.trim().slice(0, 200)}`);
		const tar = await runBytes(tarWatcher(this.watcher), short);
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

	exec(env: string, argv: string[]): Promise<void> {
		return runOk([this.sbx, "exec", env, ...argv], { timeoutSec: 30, killAfterSec: 5 });
	}

	/** `sbx stop`: the sandbox stops at once, with every exec into it (watcher, channels, windows). */
	stop(env: string): Promise<void> {
		return runOk([this.sbx, "stop", env], { timeoutSec: 60, killAfterSec: 5 });
	}
}
