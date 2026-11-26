// sbx adapter. Spec: wrap every short call as `timeout --foreground -k 2 5 sbx …`; the watcher is
// one long-lived `sbx exec -i <sandbox> <watcher>` whose liveness is tracked by its heartbeat instead.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export interface SbxConfig {
	/** sbx binary (DECK_SBX overrides, e.g. a fake for tests). */
	sbx: string;
	/** Watcher and hook-installer scripts, sent as `bash -c <script>`. */
	watcherScript: string;
	installScript: string;
}

function run(cmd: string, args: string[], timeoutArgs: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile("timeout", [...timeoutArgs, cmd, ...args], { maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
			const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
			resolve({ code, stdout, stderr });
		});
	});
}

export async function sbxLs(cfg: SbxConfig): Promise<string> {
	const r = await run(cfg.sbx, ["ls", "--format", "json"], ["--foreground", "-k", "2", "5"]);
	if (r.code !== 0) throw new Error(`sbx ls failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
	return r.stdout;
}

/** Installs (idempotently) the nudge hooks in the sandbox's user settings. Returns the installer's JSON. */
export async function installHooks(cfg: SbxConfig, sandbox: string): Promise<{ ok: boolean; changed?: boolean; error?: string }> {
	// The installer edits one file; it gets a longer budget than `sbx ls` because the first exec into an
	// idle sandbox can take 5–6 s.
	const r = await run(cfg.sbx, ["exec", "-i", sandbox, "bash", "-c", cfg.installScript, "install-hooks", "install"], ["--foreground", "-k", "2", "20"]);
	try {
		return JSON.parse(r.stdout.trim().split("\n").pop() ?? "");
	} catch {
		return { ok: false, error: `exit ${r.code}: ${r.stderr.trim().slice(0, 200)}` };
	}
}

export interface WatcherHandle {
	proc: ChildProcess;
	stop(): void;
}

/** Starts the long-lived watcher. `onLine` gets each stdout line; `onExit` fires once. */
export function startWatcher(cfg: SbxConfig, sandbox: string, onLine: (line: string) => void, onExit: (code: number | null) => void): WatcherHandle {
	const proc = spawn(cfg.sbx, ["exec", "-i", sandbox, "bash", "-c", cfg.watcherScript], { stdio: ["pipe", "pipe", "pipe"] });
	createInterface({ input: proc.stdout! }).on("line", onLine);
	proc.stderr!.resume(); // drain
	let exited = false;
	const done = (code: number | null) => {
		if (!exited) {
			exited = true;
			onExit(code);
		}
	};
	proc.on("exit", (code) => done(code));
	proc.on("error", () => done(null));
	return {
		proc,
		stop() {
			proc.kill("SIGTERM");
			setTimeout(() => !exited && proc.kill("SIGKILL"), 2000).unref();
		},
	};
}
