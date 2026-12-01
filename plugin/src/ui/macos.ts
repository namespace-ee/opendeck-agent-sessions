// macOS UI: one terminal window per session in Ghostty, iTerm2 or Terminal.app, driven through AppleScript
// (`osascript`). The first call asks for Automation permission ("OpenDeck wants to control Ghostty").
//
// A window runs a one-shot launcher script, not argv directly: each terminal takes its command differently (Ghostty:
// a shell string, iTerm2: its own quoting, Terminal.app: text typed into the user's shell, which may be fish), but all
// of them run a plain path. The launcher writes its PID (then exec's argv, so that is the session's process) and deletes
// itself.
//
// The terminal is another app with its own environment (started from the Dock: PATH=/usr/bin:/bin:/usr/sbin:/sbin),
// so the launcher sets the plugin's PATH: `sbx` and the agents are found where the plugin finds them.
//
// A handle is "<terminal>:<window key>:<pid>:<start>". The key is what the terminal's AppleScript finds the window
// by: Ghostty's terminal id and iTerm2's session id (UUIDs), Terminal.app's window id (a number, reused after a
// re-login). Closing stops the PID rather than asking the terminal: Ghostty and iTerm2 would ask "close the running
// process?"; their window then closes by itself, Terminal.app's is closed after it. The PID is stopped only while
// it has the start time the handle recorded, so a PID reused by another process (after a reboot) is never touched.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { run } from "../sys/proc.ts";
import type { UiAdapter, WindowRef } from "./ui.ts";

export const MAC_TERMINALS = ["ghostty", "iterm", "terminal"] as const;
export type MacTerminal = (typeof MAC_TERMINALS)[number];

const APP: Record<MacTerminal, { id: string; bundle: string; name: string }> = {
	ghostty: { id: "com.mitchellh.ghostty", bundle: "Ghostty.app", name: "Ghostty" },
	iterm: { id: "com.googlecode.iterm2", bundle: "iTerm.app", name: "iTerm2" },
	terminal: { id: "com.apple.Terminal", bundle: "Terminal.app", name: "Terminal" },
};

export interface MacConfig {
	terminal: MacTerminal;
	osascript: string; // DECK_OSASCRIPT overrides (a fake in tests)
	/** Where launchers and their PID files go. */
	dir?: string;
	/** Is that terminal installed (default: isInstalled)? Only installed ones are offered. */
	installed?: (t: MacTerminal) => boolean;
}

export interface MacRef {
	terminal: MacTerminal;
	key: string;
	/** PID of the session's process; 0 if it never reported one. */
	pid: number;
	/** That process's start time (ms since the epoch, whole seconds); 0 if unknown. */
	start: number;
}

export function parseRef(ref: WindowRef | undefined): MacRef | undefined {
	const m = /^(ghostty|iterm|terminal):([^:]+):(\d+):(\d+)$/.exec(ref ?? "");
	return m ? { terminal: m[1] as MacTerminal, key: m[2], pid: Number(m[3]), start: Number(m[4]) } : undefined;
}

export function formatRef(r: MacRef): WindowRef {
	return `${r.terminal}:${r.key}:${r.pid}:${r.start}`;
}

/** Start time of a running process (ms since the epoch, whole seconds); undefined if there is no such process. */
export function startTimeOf(pid: number): number | undefined {
	try {
		const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] });
		const t = Date.parse(out.trim());
		return Number.isNaN(t) ? undefined : t;
	} catch {
		return undefined;
	}
}

const APP_DIRS = ["/Applications", join(homedir(), "Applications"), "/System/Applications/Utilities", "/Applications/Utilities"];

export function isInstalled(t: MacTerminal): boolean {
	return APP_DIRS.some((d) => existsSync(join(d, APP[t].bundle)));
}

/** POSIX shell single-quoting. */
export function shq(s: string): string {
	return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** The terminal to use: DECK_TERMINAL if set, else the first of Ghostty, iTerm2, Terminal.app that is running, else
 *  the first installed. */
export async function pickTerminal(env = process.env.DECK_TERMINAL): Promise<MacTerminal> {
	if (env) {
		if ((MAC_TERMINALS as readonly string[]).includes(env)) return env as MacTerminal;
		throw new Error(`DECK_TERMINAL must be one of ${MAC_TERMINALS.join(", ")}, not ${env}`);
	}
	for (const t of MAC_TERMINALS) {
		const r = await run(["pgrep", "-qf", `/${APP[t].bundle}/Contents/MacOS/`], { timeoutSec: 3, killAfterSec: 1 });
		if (r.code === 0) return t;
	}
	return MAC_TERMINALS.find(isInstalled) ?? "terminal";
}

// AppleScript per terminal. Each takes its values as `argv` (no quoting of our own) and is told the app by its bundle
// id. `list` doesn't start the app: it answers nothing if the app isn't running.
const SCRIPTS: Record<MacTerminal, { open: string; list: string; focus: string; title: string; close?: string }> = {
	ghostty: {
		open: `on run argv
	tell application id "com.mitchellh.ghostty"
		set cfg to new surface configuration
		set command of cfg to item 1 of argv
		set w to new window with configuration cfg
		activate
		return id of focused terminal of selected tab of w
	end tell
end run`,
		list: `if application id "com.mitchellh.ghostty" is running then
	tell application id "com.mitchellh.ghostty"
		set AppleScript's text item delimiters to linefeed
		return (id of every terminal) as text
	end tell
end if`,
		focus: `on run argv
	tell application id "com.mitchellh.ghostty"
		focus terminal id (item 1 of argv)
		activate
	end tell
end run`,
		title: `on run argv
	tell application id "com.mitchellh.ghostty" to perform action ("set_surface_title:" & item 2 of argv) on terminal id (item 1 of argv)
end run`,
	},
	iterm: {
		open: `on run argv
	tell application id "com.googlecode.iterm2"
		set w to create window with default profile command (item 1 of argv)
		activate
		return id of current session of w
	end tell
end run`,
		list: `if application id "com.googlecode.iterm2" is running then
	tell application id "com.googlecode.iterm2"
		set ids to {}
		repeat with w in windows
			repeat with t in tabs of w
				repeat with s in sessions of t
					set end of ids to id of s
				end repeat
			end repeat
		end repeat
		set AppleScript's text item delimiters to linefeed
		return ids as text
	end tell
end if`,
		// Window, tab and session are found by position, and selecting a window reorders them: select it last.
		focus: `on run argv
	tell application id "com.googlecode.iterm2"
		repeat with w in windows
			repeat with t in tabs of w
				repeat with s in sessions of t
					if id of s is (item 1 of argv) then
						select t
						select s
						select w
						activate
						return
					end if
				end repeat
			end repeat
		end repeat
		error "no such session"
	end tell
end run`,
		title: `on run argv
	tell application id "com.googlecode.iterm2"
		repeat with w in windows
			repeat with t in tabs of w
				repeat with s in sessions of t
					if id of s is (item 1 of argv) then
						set name of s to (item 2 of argv)
						return
					end if
				end repeat
			end repeat
		end repeat
		error "no such session"
	end tell
end run`,
	},
	terminal: {
		// do script types into the user's shell: exec, so the launcher replaces it. If Terminal wasn't running, it
		// opens its own first window as it starts: run in that one rather than leave it empty beside ours.
		open: `on run argv
	tell application id "com.apple.Terminal"
		set wasRunning to running
		if wasRunning then
			set t to do script ("exec " & item 1 of argv)
		else
			launch
			repeat 50 times
				if (count of windows) > 0 then exit repeat
				delay 0.1
			end repeat
			set t to do script ("exec " & item 1 of argv) in window 1
		end if
		activate
		repeat with w in windows
			if tabs of w contains t then return id of w
		end repeat
		error "new window not found"
	end tell
end run`,
		list: `if application id "com.apple.Terminal" is running then
	tell application id "com.apple.Terminal"
		set AppleScript's text item delimiters to linefeed
		return (id of every window) as text
	end tell
end if`,
		focus: `on run argv
	tell application id "com.apple.Terminal"
		set w to window id ((item 1 of argv) as integer)
		set miniaturized of w to false
		set index of w to 1
		activate
	end tell
end run`,
		title: `on run argv
	tell application id "com.apple.Terminal"
		set t to tab 1 of window id ((item 1 of argv) as integer)
		set custom title of t to (item 2 of argv)
		set title displays custom title of t to true
	end tell
end run`,
		close: `on run argv
	tell application id "com.apple.Terminal" to close window id ((item 1 of argv) as integer)
end run`,
	},
};

export class MacUi implements UiAdapter {
	private readonly cfg: MacConfig;
	private readonly dir: string;
	/** Window keys that exist, as the last refresh() (or open()) saw them. */
	private live = new Set<string>();

	constructor(cfg: MacConfig) {
		this.cfg = { ...cfg };
		this.dir = cfg.dir ?? join(tmpdir(), "opendeck-agent-sessions");
	}

	get id(): string {
		return `macos-${this.cfg.terminal}`;
	}

	/** The installed ones. */
	terminalChoices(): Array<{ id: string; name: string }> {
		const installed = this.cfg.installed ?? isInstalled;
		return MAC_TERMINALS.filter(installed).map((t) => ({ id: t, name: APP[t].name === "Terminal" ? "Terminal.app" : APP[t].name }));
	}

	/** "" = automatic: pickTerminal (DECK_TERMINAL, else the first running, else the first installed). */
	async setTerminal(id: string): Promise<void> {
		const t = id === "" ? await pickTerminal() : id;
		if (!(MAC_TERMINALS as readonly string[]).includes(t)) throw new Error(`no such terminal: ${t}`);
		if (t === this.cfg.terminal) return;
		this.cfg.terminal = t as MacTerminal;
		this.live = new Set();
		await this.refresh().catch(() => {}); // the next round tries again
	}

	async open(title: string, argv: string[]): Promise<WindowRef | undefined> {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const n = randomUUID();
		const launcher = join(this.dir, `${n}.sh`);
		const pidFile = join(this.dir, `${n}.pid`);
		const lines = ["#!/bin/sh", 'rm -f "$0"', `echo $$ > ${shq(pidFile)}`, `export PATH=${shq(process.env.PATH ?? "/usr/bin:/bin")}`, 'cd "$HOME" 2>/dev/null || cd /', `exec ${argv.map(shq).join(" ")}`, ""];
		writeFileSync(launcher, lines.join("\n"), { mode: 0o700 });
		let key: string;
		try {
			key = await this.osa(SCRIPTS[this.cfg.terminal].open, [launcher], 15);
		} catch (err) {
			try {
				unlinkSync(launcher);
			} catch {
				/* the terminal ran it after all */
			}
			throw err;
		}
		if (!key) return undefined;
		this.live.add(key);
		const pid = await readPid(pidFile, 5000);
		const start = pid ? (startTimeOf(pid) ?? 0) : 0;
		const ref = formatRef({ terminal: this.cfg.terminal, key, pid: start ? pid : 0, start });
		await this.setTitle(ref, title).catch(() => {}); // only cosmetic; the next sync tries again if it changes
		return ref;
	}

	isOpen(ref: WindowRef | undefined): boolean {
		const r = parseRef(ref);
		return !!r && r.terminal === this.cfg.terminal && this.live.has(r.key);
	}

	async refresh(): Promise<void> {
		const out = await this.osa(SCRIPTS[this.cfg.terminal].list, [], 5);
		this.live = new Set(out.split("\n").map((s) => s.trim()).filter(Boolean));
	}

	close(ref: WindowRef): void {
		const r = this.mine(ref);
		const close = SCRIPTS[this.cfg.terminal].close;
		// Only the very process the window was opened with: same PID and start time.
		if (r.pid > 0 && r.start > 0 && startTimeOf(r.pid) === r.start) {
			try {
				process.kill(r.pid, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
		this.live.delete(r.key);
		// Terminal.app keeps a window whose process ended; with nothing running in it, it closes without asking.
		if (close) setTimeout(() => this.osa(close, [r.key], 5).catch(() => {}), 500).unref();
	}

	async focus(ref: WindowRef): Promise<void> {
		await this.osa(SCRIPTS[this.cfg.terminal].focus, [this.mine(ref).key], 5);
	}

	async setTitle(ref: WindowRef, title: string): Promise<void> {
		await this.osa(SCRIPTS[this.cfg.terminal].title, [this.mine(ref).key, title], 5);
	}

	/** No macOS terminal offers this to scripts (the Dock bounces only for the app's own requests): the key's colour
	 *  shows it. */
	async setAttention(): Promise<void> {}

	windowTitle(label: string, name: string, state: string): string {
		return [label, name, state].join(" • ");
	}

	private mine(ref: WindowRef): MacRef {
		const r = parseRef(ref);
		if (!r || r.terminal !== this.cfg.terminal || !this.live.has(r.key)) throw new Error(`not an open ${APP[this.cfg.terminal].name} window: ${ref}`);
		return r;
	}

	private async osa(script: string, args: string[], timeoutSec: number): Promise<string> {
		const r = await run([this.cfg.osascript, "-e", script, ...args], { timeoutSec, killAfterSec: 1 });
		if (r.code !== 0) throw new Error(`osascript failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
		return r.stdout.trim();
	}
}

/** The PID the launcher wrote, once it's there (0 if it never is). */
async function readPid(file: string, ms: number): Promise<number> {
	const end = Date.now() + ms;
	for (;;) {
		try {
			const pid = Number(readFileSync(file, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) {
				unlinkSync(file);
				return pid;
			}
		} catch {
			/* not yet */
		}
		if (Date.now() > end) return 0;
		await new Promise((r) => setTimeout(r, 50));
	}
}
