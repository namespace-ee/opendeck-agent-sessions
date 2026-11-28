// Plasma 6 UI: Konsole windows and KWin focus. Spec "Key press and windows": one Konsole window per session,
// tracked by PID (`konsole --separate` never forks, so the PID owns exactly that window). Focus goes through
// a temporary KWin script (workspace.activeWindow = the window with that pid).
//
// Handles are persisted, so they outlive the process they name: after a reboot or a re-login the same PID can
// belong to some other Konsole window. A handle therefore also carries the process's start time (field 22 of
// /proc/<pid>/stat: set at fork, unchanged by exec), and every operation checks both before acting.
import { spawn } from "node:child_process";
import { readFileSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { run } from "../sys/proc.ts";
import type { UiAdapter, WindowRef } from "./ui.ts";

export interface Plasma6Config {
	konsole: string; // DECK_KONSOLE overrides
	qdbus: string; // DECK_QDBUS overrides (qdbus6 on Plasma 6)
}

export interface KonsoleRef {
	pid: number;
	/** Process start time, in clock ticks since boot. */
	start: number;
}

/** Parses a "konsole:<pid>:<start>" handle. Undefined for anything else: another UI's handle, or an old
 *  "konsole:<pid>" one, which can't be told apart from a reused PID and so is treated as closed. */
export function parseRef(ref: WindowRef | undefined): KonsoleRef | undefined {
	const m = /^konsole:(\d+):(\d+)$/.exec(ref ?? "");
	return m ? { pid: Number(m[1]), start: Number(m[2]) } : undefined;
}

export function formatRef(r: KonsoleRef): WindowRef {
	return `konsole:${r.pid}:${r.start}`;
}

/** Start time of a running process (clock ticks since boot); undefined if there is no such process. */
export function startTimeOf(pid: number): number | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// "pid (comm) state ppid …": comm may hold spaces and parentheses, so split after the last ")".
		// The fields after it start at field 3; starttime is field 22.
		const v = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[22 - 3]);
		return Number.isInteger(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

/** True if pid is a running process whose executable name is konsole. */
export function isKonsole(pid: number | undefined): boolean {
	if (!pid) return false;
	try {
		return readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "konsole";
	} catch {
		return false;
	}
}

/** The window's PID, if the handle still names the very Konsole process it was made for. */
export function livePid(ref: WindowRef | undefined): number | undefined {
	const r = parseRef(ref);
	return r && isKonsole(r.pid) && startTimeOf(r.pid) === r.start ? r.pid : undefined;
}

const isDir = (d: string | undefined): d is string => {
	if (!d || !isAbsolute(d)) return false;
	try {
		return statSync(d).isDirectory();
	} catch {
		return false;
	}
};

/** Where an attach window starts: the session's directory if it exists here, else home, else "/". Never the
 *  plugin's own directory (OpenDeck's cwd for us): Claude doesn't trust it. Always an existing directory. */
export function workDir(cwd: string | undefined, home = homedir()): string {
	return isDir(cwd) ? cwd : isDir(home) ? home : "/";
}

export class Plasma6Ui implements UiAdapter {
	readonly id = "plasma6";
	private readonly cfg: Plasma6Config;
	private seq = 0;

	constructor(cfg: Plasma6Config) {
		this.cfg = cfg;
	}

	async open(title: string, argv: string[], cwd?: string): Promise<WindowRef | undefined> {
		const dir = workDir(cwd);
		const p = spawn(this.cfg.konsole, ["--separate", "--workdir", dir, "-p", `tabtitle=${title}`, "-e", ...argv], { cwd: dir, detached: true, stdio: "ignore" });
		p.on("error", () => {});
		p.unref();
		if (!p.pid) return undefined;
		// Read at once, while the child surely still is ours; the start time is there even before konsole exec'd.
		const start = startTimeOf(p.pid);
		return start === undefined ? undefined : formatRef({ pid: p.pid, start });
	}

	isOpen(ref: WindowRef | undefined): boolean {
		return livePid(ref) !== undefined;
	}

	async refresh(): Promise<void> {
		// isOpen reads /proc directly: nothing to cache.
	}

	close(ref: WindowRef): void {
		const pid = livePid(ref);
		if (pid) process.kill(pid, "SIGTERM");
	}

	focus(ref: WindowRef): Promise<void> {
		return this.kwinOnWindow(ref, "focus", "workspace.activeWindow = w;");
	}

	/** Sets the title of a `konsole --separate` window through its own D-Bus name (org.kde.konsole-<pid>):
	 *  the tab title format (so Konsole keeps it) and the displayed title (so it shows at once). */
	async setTitle(ref: WindowRef, title: string): Promise<void> {
		const svc = `org.kde.konsole-${this.pid(ref)}`;
		await this.qdbus([svc, "/Sessions/1", "org.kde.konsole.Session.setTabTitleFormat", "0", title]);
		await this.qdbus([svc, "/Sessions/1", "org.kde.konsole.Session.setTitle", "1", title]);
	}

	/** Marks (or unmarks) the window as wanting attention: its taskbar entry is highlighted, focus is unchanged. */
	setAttention(ref: WindowRef, on: boolean): Promise<void> {
		return this.kwinOnWindow(ref, "attention", `w.demandsAttention = ${on ? "true" : "false"};`);
	}

	/** "<label> • <session name> • <state>" (Konsole appends " — Konsole"). "%" is dropped: Konsole reads the
	 *  title as a format with %-placeholders. */
	windowTitle(label: string, name: string, state: string): string {
		return [label, name, state].map((s) => s.replaceAll("%", "")).join(" • ");
	}

	/** Never hands out a PID the handle no longer owns. */
	private pid(ref: WindowRef): number {
		const pid = livePid(ref);
		if (pid === undefined) throw new Error(`not an open Konsole window: ${ref}`);
		return pid;
	}

	private async qdbus(args: string[]): Promise<string> {
		const r = await run([this.cfg.qdbus, ...args], { timeoutSec: 3, killAfterSec: 1 });
		if (r.code !== 0) throw new Error(`qdbus failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
		return r.stdout.trim();
	}

	/** Runs a one-shot KWin script (load, run, unload) on the window owned by the handle's pid; `body` sees it as `w`. */
	private async kwinOnWindow(ref: WindowRef, kind: string, body: string): Promise<void> {
		const pid = this.pid(ref);
		const name = `deck-${kind}-${process.pid}-${++this.seq}`;
		const file = join(tmpdir(), `${name}.js`);
		writeFileSync(file, `const ws = workspace.windowList().filter(w => w.pid === ${pid});\nif (ws.length) { const w = ws[0]; ${body} }\n`);
		try {
			const id = await this.qdbus(["org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.loadScript", file, name]);
			if (!/^\d+$/.test(id) || id === "-1") throw new Error(`loadScript returned ${id}`);
			await this.qdbus(["org.kde.KWin", `/Scripting/Script${id}`, "org.kde.kwin.Script.run"]);
			await new Promise((r) => setTimeout(r, 300));
		} finally {
			await this.qdbus(["org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.unloadScript", name]).catch(() => {});
			try {
				unlinkSync(file);
			} catch {
				/* gone */
			}
		}
	}
}
