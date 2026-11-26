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

export function openAttach(cfg: DesktopConfig, sandbox: string, id: string): number | undefined {
	const p = spawn(cfg.konsole, ["--separate", "-e", cfg.sbx, "exec", "-it", sandbox, "claude", "attach", id], { detached: true, stdio: "ignore" });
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

let seq = 0;
/** Raises and focuses the KWin window owned by pid, with a one-shot KWin script. */
export async function focusWindow(cfg: DesktopConfig, pid: number): Promise<void> {
	const name = `deck-focus-${process.pid}-${++seq}`;
	const file = join(tmpdir(), `${name}.js`);
	writeFileSync(file, `const w = workspace.windowList().filter(w => w.pid === ${Number(pid)});\nif (w.length) workspace.activeWindow = w[0];\n`);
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
