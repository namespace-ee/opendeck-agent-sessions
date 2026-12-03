// Process helpers shared by the UI and host adapters. Knows nothing about agents, hosts or windows.
import { execFile, spawn, spawnSync } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	/** Sent SIGTERM after this long (the result's code is then 124, as with GNU `timeout`). */
	timeoutSec: number;
	/** Then SIGKILL after this much longer. */
	killAfterSec: number;
	/** Written to the child's stdin, which is then closed (default: closed at once). */
	input?: Buffer;
}

/** Runs argv with a time limit. Never rejects: a failure is a non-zero code. */
export async function run(argv: string[], o: RunOptions): Promise<RunResult> {
	const r = await runBytes(argv, o);
	return { code: r.code, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}

/** run(), for a command whose output doesn't matter: rejects if it fails (or times out), with the start of its stderr. */
export async function runOk(argv: string[], o: RunOptions): Promise<void> {
	const r = await run(argv, o);
	if (r.code !== 0) throw new Error(`${argv.join(" ")} failed (${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 200)}` : ""}`);
}

/** run(), with stdout as bytes (e.g. a tar stream). The child stays in our process group, so it can't take the
 *  terminal. Timed by our own timers, not GNU `timeout` (not on every macOS). */
export function runBytes(argv: string[], o: RunOptions): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	return new Promise((resolve) => {
		let timedOut = false;
		const child = execFile(argv[0], argv.slice(1), { maxBuffer: 4 << 20, encoding: "buffer" }, (err, stdout, stderr) => {
			clearTimeout(term);
			clearTimeout(kill);
			const code = timedOut ? 124 : err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
			resolve({ code, stdout, stderr: stderr.toString("utf8") });
		});
		const term = setTimeout(() => {
			timedOut = true;
			child.kill("SIGTERM");
		}, o.timeoutSec * 1000);
		const kill = setTimeout(() => child.kill("SIGKILL"), (o.timeoutSec + o.killAfterSec) * 1000);
		child.stdin?.on("error", () => {}); // a child that exits without reading must not crash the plugin
		child.stdin?.end(o.input);
	});
}

/** A long-lived child with piped stdio. Its stdin is the lifeline: when we die, it reads EOF. */
export interface Proc {
	readonly stdin: Writable;
	readonly stdout: Readable;
	/** Called once, on exit or on a spawn error (code null). */
	onExit(cb: (code: number | null) => void): void;
	/** SIGTERM, then SIGKILL after 2 s if it is still there. */
	stop(): void;
}

/** argv wrapped so the child ends when we do, even if we are SIGKILLed. For programs that never read stdin, so can't
 *  tell we died themselves. The child's exit code is the wrapper's.
 *  - Linux with setpriv (util-linux): `setpriv --pdeathsig TERM`, which replaces itself with the program, so the
 *    kernel's parent-death signal sits on the program itself.
 *  - Elsewhere (macOS): a shell keeps our stdin pipe and kills the child when it reads EOF there (or on SIGTERM).
 *    After the child exits by itself the shell is gone too, and EOF follows: then nothing is killed (its PID may
 *    already be someone else's). */
export function tiedArgv(argv: string[], setpriv = hasSetpriv()): string[] {
	if (setpriv) return ["setpriv", "--pdeathsig", "TERM", ...argv];
	const script = 'exec 3<&0; "$@" </dev/null & c=$!; trap \'kill $c 2>/dev/null\' TERM; { cat >/dev/null; kill -0 $$ 2>/dev/null && kill $c 2>/dev/null; } <&3 & wait $c';
	return ["/bin/sh", "-c", script, "sh", ...argv];
}

let setprivFound: boolean | undefined;

/** Linux with setpriv on PATH; checked once. */
export function hasSetpriv(): boolean {
	setprivFound ??= process.platform === "linux" && spawnSync("setpriv", ["--version"], { stdio: "ignore" }).status === 0;
	return setprivFound;
}

export function spawnProc(argv: string[]): Proc {
	const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "pipe"] });
	child.stderr!.resume(); // drain
	child.stdin!.on("error", () => {}); // writing to a dead child must not crash the plugin
	let exited = false;
	const exitCbs: Array<(code: number | null) => void> = [];
	const done = (code: number | null) => {
		if (exited) return;
		exited = true;
		for (const cb of exitCbs) cb(code);
	};
	child.on("exit", (code) => done(code));
	child.on("error", () => done(null));
	return {
		stdin: child.stdin!,
		stdout: child.stdout!,
		onExit: (cb) => void exitCbs.push(cb),
		stop() {
			child.kill("SIGTERM");
			setTimeout(() => !exited && child.kill("SIGKILL"), 2000).unref();
		},
	};
}
