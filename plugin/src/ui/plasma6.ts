// Plasma 6 UI: Konsole windows and KWin focus. Spec "Key press and windows": one Konsole window per session,
// tracked by PID (`konsole --separate` never forks, so the PID owns exactly that window). Focus goes through
// a temporary KWin script (workspace.activeWindow = the window with that pid).
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../sys/proc.ts";
import type { UiAdapter, WindowRef } from "./ui.ts";

export interface Plasma6Config {
	konsole: string; // DECK_KONSOLE overrides
	qdbus: string; // DECK_QDBUS overrides (qdbus6 on Plasma 6)
}

/** The PID inside a "konsole:<pid>" handle; undefined for anything else (e.g. another UI's handle). */
export function pidOf(ref: WindowRef | undefined): number | undefined {
	const m = /^konsole:(\d+)$/.exec(ref ?? "");
	return m ? Number(m[1]) : undefined;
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

export class Plasma6Ui implements UiAdapter {
	readonly id = "plasma6";
	private readonly cfg: Plasma6Config;
	private seq = 0;

	constructor(cfg: Plasma6Config) {
		this.cfg = cfg;
	}

	async open(title: string, argv: string[]): Promise<WindowRef | undefined> {
		const p = spawn(this.cfg.konsole, ["--separate", "-p", `tabtitle=${title}`, "-e", ...argv], { detached: true, stdio: "ignore" });
		p.on("error", () => {});
		p.unref();
		return p.pid ? `konsole:${p.pid}` : undefined;
	}

	isOpen(ref: WindowRef | undefined): boolean {
		return isKonsole(pidOf(ref));
	}

	async refresh(): Promise<void> {
		// isOpen reads /proc directly: nothing to cache.
	}

	close(ref: WindowRef): void {
		const pid = pidOf(ref);
		if (pid && isKonsole(pid)) process.kill(pid, "SIGTERM");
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

	private pid(ref: WindowRef): number {
		const pid = pidOf(ref);
		if (pid === undefined) throw new Error(`not a Konsole window: ${ref}`);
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
