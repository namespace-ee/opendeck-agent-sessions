// Konsole windows and KWin focus. Spec "Key press and windows":
// one Konsole window per session, tracked by PID; short press focuses it via a temporary KWin script
// (workspace.activeWindow = the window with that pid) or opens
//   konsole --separate -e sbx exec -it <sandbox> claude attach <id>
// long press closes it and opens a fresh attach.
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface DesktopConfig {
	konsole: string; // DECK_KONSOLE overrides
	sbx: string;
	qdbus: string; // DECK_QDBUS overrides (qdbus6 on Plasma 6)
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

/** Window title: "<sandbox> • <session name> • <state>" (Konsole appends " — Konsole"). "%" is dropped:
 *  Konsole reads the title as a format with %-placeholders. */
export function windowTitle(sandbox: string, name: string, state: string): string {
	return [sandbox, name, state].map((s) => s.replaceAll("%", "")).join(" • ");
}

export function openAttach(cfg: DesktopConfig, sandbox: string, id: string, title: string): number | undefined {
	const p = spawn(cfg.konsole, ["--separate", "-p", `tabtitle=${title}`, "-e", cfg.sbx, "exec", "-it", sandbox, "claude", "attach", id], {
		detached: true,
		stdio: "ignore",
	});
	p.on("error", () => {});
	p.unref();
	return p.pid;
}

export function closeWindow(pid: number): void {
	if (isKonsole(pid)) process.kill(pid, "SIGTERM");
}

function qdbus(cfg: DesktopConfig, args: string[]): Promise<string> {
	return new Promise((resolve, reject) =>
		execFile("timeout", ["-k", "1", "3", cfg.qdbus, ...args], (err, stdout) => (err ? reject(err) : resolve(stdout.trim()))),
	);
}

/** Sets the title of a `konsole --separate` window through its own D-Bus name (org.kde.konsole-<pid>):
 *  the tab title format (so Konsole keeps it) and the displayed title (so it shows at once). */
export async function setWindowTitle(cfg: DesktopConfig, pid: number, title: string): Promise<void> {
	const svc = `org.kde.konsole-${Number(pid)}`;
	await qdbus(cfg, [svc, "/Sessions/1", "org.kde.konsole.Session.setTabTitleFormat", "0", title]);
	await qdbus(cfg, [svc, "/Sessions/1", "org.kde.konsole.Session.setTitle", "1", title]);
}

let seq = 0;
/** Runs a one-shot KWin script (load, run, unload) on the window owned by pid; `body` sees it as `w`. */
async function kwinOnWindow(cfg: DesktopConfig, pid: number, kind: string, body: string): Promise<void> {
	const name = `deck-${kind}-${process.pid}-${++seq}`;
	const file = join(tmpdir(), `${name}.js`);
	writeFileSync(file, `const ws = workspace.windowList().filter(w => w.pid === ${Number(pid)});\nif (ws.length) { const w = ws[0]; ${body} }\n`);
	try {
		const id = await qdbus(cfg, ["org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.loadScript", file, name]);
		if (!/^\d+$/.test(id) || id === "-1") throw new Error(`loadScript returned ${id}`);
		await qdbus(cfg, ["org.kde.KWin", `/Scripting/Script${id}`, "org.kde.kwin.Script.run"]);
		await new Promise((r) => setTimeout(r, 300));
	} finally {
		await qdbus(cfg, ["org.kde.KWin", "/Scripting", "org.kde.kwin.Scripting.unloadScript", name]).catch(() => {});
		try {
			unlinkSync(file);
		} catch {
			/* gone */
		}
	}
}

/** Raises and focuses the window owned by pid. */
export function focusWindow(cfg: DesktopConfig, pid: number): Promise<void> {
	return kwinOnWindow(cfg, pid, "focus", "workspace.activeWindow = w;");
}

/** Marks (or unmarks) the window as wanting attention: its taskbar entry is highlighted, focus is unchanged. */
export function setAttention(cfg: DesktopConfig, pid: number, on: boolean): Promise<void> {
	return kwinOnWindow(cfg, pid, "attention", `w.demandsAttention = ${on ? "true" : "false"};`);
}
