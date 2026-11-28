// Process helpers shared by the UI and host adapters. Knows nothing about agents, hosts or windows.
import { execFile, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

export interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

export interface RunOptions {
	/** Sent SIGTERM after this long. */
	timeoutSec: number;
	/** Then SIGKILL after this much longer. */
	killAfterSec: number;
	/** `timeout --foreground`: keep the child in our process group, so it can't take the terminal. */
	foreground?: boolean;
	/** Written to the child's stdin, which is then closed (default: closed at once). */
	input?: Buffer;
}

/** Runs argv under GNU `timeout`. Never rejects: a failure is a non-zero code. */
export async function run(argv: string[], o: RunOptions): Promise<RunResult> {
	const r = await runBytes(argv, o);
	return { code: r.code, stdout: r.stdout.toString("utf8"), stderr: r.stderr };
}

/** run(), with stdout as bytes (e.g. a tar stream). */
export function runBytes(argv: string[], o: RunOptions): Promise<{ code: number; stdout: Buffer; stderr: string }> {
	const t = [...(o.foreground ? ["--foreground"] : []), "-k", String(o.killAfterSec), String(o.timeoutSec)];
	return new Promise((resolve) => {
		const child = execFile("timeout", [...t, ...argv], { maxBuffer: 4 << 20, encoding: "buffer" }, (err, stdout, stderr) => {
			const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
			resolve({ code, stdout, stderr: stderr.toString("utf8") });
		});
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
