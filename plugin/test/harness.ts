// Fake OpenDeck: a WebSocket server that launches the built plugin the way OpenDeck does
// (-port -pluginUUID -registerEvent -info), acts as a deck of keys, and records what the plugin sends.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { once } from "node:events";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

export interface Sent {
	event: string;
	context?: string;
	payload?: Record<string, unknown>;
}

export class FakeOpenDeck {
	readonly sent: Sent[] = [];
	readonly images = new Map<string, string>();
	globalSettings: Record<string, unknown> = {};
	private wss!: WebSocketServer;
	private ws?: WebSocket;
	private proc?: ChildProcess;
	stderr = "";
	private waiters: Array<() => void> = [];

	readonly pluginDir: string;
	readonly pluginUUID: string;
	readonly env: NodeJS.ProcessEnv;
	readonly initialSettings: Record<string, unknown>;

	constructor(pluginDir: string, pluginUUID: string, env: NodeJS.ProcessEnv, initialSettings: Record<string, unknown> = {}) {
		this.pluginDir = pluginDir;
		this.pluginUUID = pluginUUID;
		this.env = env;
		this.initialSettings = initialSettings;
	}

	get actionUUID(): string {
		return this.pluginUUID.replace(/\.sdPlugin$/, "") + ".session";
	}

	get overviewUUID(): string {
		return this.pluginUUID.replace(/\.sdPlugin$/, "") + ".overview";
	}

	/** Places an overview key with its own settings, as OpenDeck does with settings kept in the profile. */
	placeOverview(context: string, settings: Record<string, unknown>, row = 3, column = 0): void {
		this.send({ event: "willAppear", action: this.overviewUUID, context, device: "vd", payload: { settings, coordinates: { row, column }, controller: "Keypad", state: 0 } });
	}

	/** Sent to the plugin as the key's settings panel would (sendToPlugin). */
	fromPanel(context: string, payload: Record<string, unknown>, action = this.actionUUID): void {
		this.send({ event: "sendToPlugin", action, context, payload });
	}

	async start(): Promise<void> {
		this.wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(this.wss, "listening");
		const port = (this.wss.address() as AddressInfo).port;
		const connected = new Promise<void>((resolve) => {
			this.wss.on("connection", (ws) => {
				this.ws = ws;
				ws.on("message", (raw) => this.onMessage(JSON.parse(String(raw)) as Sent & { uuid?: string }, resolve));
			});
		});
		this.proc = spawn(process.execPath, [`${this.pluginDir}/bin/plugin.mjs`, "-port", String(port), "-pluginUUID", this.pluginUUID, "-registerEvent", "registerPlugin", "-info", "{}"], {
			env: this.env,
			stdio: ["ignore", "inherit", "pipe"],
		});
		this.proc.stderr!.on("data", (d) => (this.stderr += d));
		await connected;
	}

	private onMessage(m: Sent & { uuid?: string }, registered: () => void): void {
		this.sent.push(m);
		if (m.event === "registerPlugin") registered();
		if (m.event === "getGlobalSettings") this.send({ event: "didReceiveGlobalSettings", payload: { settings: this.initialSettings } });
		if (m.event === "setGlobalSettings") this.globalSettings = m.payload ?? {};
		if (m.event === "setImage" && m.context) this.images.set(m.context, String(m.payload?.image ?? ""));
		for (const w of this.waiters.splice(0)) w();
	}

	send(msg: object): void {
		this.ws!.send(JSON.stringify(msg));
	}

	/** Places our action on a rows×cols block. Contexts are "k<row><col>". */
	placeGrid(rows: number, cols: number): string[] {
		const ctx: string[] = [];
		for (let r = 0; r < rows; r++)
			for (let c = 0; c < cols; c++) {
				const context = `k${r}${c}`;
				ctx.push(context);
				this.send({ event: "willAppear", action: this.actionUUID, context, device: "vd", payload: { settings: {}, coordinates: { row: r, column: c }, controller: "Keypad", state: 0 } });
			}
		return ctx;
	}

	keyDown(context: string, action = this.actionUUID): void {
		this.send({ event: "keyDown", action, context, device: "vd", payload: { settings: {}, coordinates: { row: 0, column: 0 } } });
	}
	keyUp(context: string, action = this.actionUUID): void {
		this.send({ event: "keyUp", action, context, device: "vd", payload: { settings: {}, coordinates: { row: 0, column: 0 } } });
	}

	/** Every text drawn on a key. */
	texts(context: string): string[] {
		const img = this.images.get(context);
		if (!img) return [];
		const svg = Buffer.from(img.split(",")[1], "base64").toString();
		return [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
	}

	/** The state label drawn on a key ("" for an empty key). */
	label(context: string): string {
		const img = this.images.get(context);
		if (!img) return "(none)";
		const svg = Buffer.from(img.split(",")[1], "base64").toString();
		const texts = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
		return texts.length ? texts[texts.length - 1] : "";
	}

	async waitFor(cond: () => boolean, ms = 8000, what = "condition"): Promise<void> {
		const end = Date.now() + ms;
		while (!cond()) {
			if (Date.now() > end) throw new Error(`timed out waiting for ${what}; plugin stderr:\n${this.stderr}`);
			await Promise.race([new Promise<void>((r) => this.waiters.push(r)), new Promise((r) => setTimeout(r, 100))]);
		}
	}

	/** Kills the plugin the hard way (no cleanup possible), as a crash or a forced reload would. */
	/** Closes the plugin's connection, as OpenDeck does when it quits or reloads the plugin. */
	disconnect(): void {
		this.ws?.close();
	}

	/** Resolves once the plugin process has exited (undefined after `ms`). */
	async exited(ms = 5000): Promise<number | null | undefined> {
		if (!this.proc) return undefined;
		if (this.proc.exitCode !== null) return this.proc.exitCode;
		return Promise.race([once(this.proc, "exit").then(([code]) => code as number | null), new Promise<undefined>((r) => setTimeout(r, ms))]);
	}

	kill9(): void {
		this.proc?.kill("SIGKILL");
	}

	async stop(): Promise<void> {
		this.proc?.kill("SIGTERM");
		if (this.proc && this.proc.exitCode === null) await Promise.race([once(this.proc, "exit"), new Promise((r) => setTimeout(r, 3000))]);
		this.wss.close();
	}
}

// ── processes (Linux: /proc; macOS: lsof and ps) ─────────────────────

const linux = process.platform === "linux";

/** Skip option for tests of Konsole windows (/proc, KWin): Linux only. */
export const linuxOnly = linux ? false : "Konsole windows: Linux only";
const pids = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p));

/** How many processes hold `file` open (e.g. a watcher's FIFO). On macOS only bash, sh and node are looked at
 *  (who holds a watcher FIFO); lsof can't find a FIFO by its path there. */
export function holders(file: string): number {
	if (linux) {
		let n = 0;
		for (const pid of pids()) {
			try {
				if (readdirSync(`/proc/${pid}/fd`).some((fd) => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) === file; } catch { return false; } })) n++;
			} catch { /* gone or not ours */ }
		}
		return n;
	}
	let real: string;
	try {
		real = realpathSync(file);
	} catch {
		return 0;
	}
	let out = "";
	try {
		out = execFileSync("lsof", ["-c", "bash", "-c", "sh", "-c", "node", "-Fpn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	} catch (e) {
		out = String((e as { stdout?: unknown }).stdout ?? ""); // lsof exits 1 on any warning
	}
	const found = new Set<string>();
	let pid = "";
	for (const line of out.split("\n")) {
		if (line.startsWith("p")) pid = line.slice(1);
		else if (line === `n${real}`) found.add(pid);
	}
	return found.size;
}

/** How many processes have every one of `args` in their command line and, if given, `env` (KEY=VALUE) in their
 *  environment. macOS shows no environment for system binaries (/bin/*): match those by argv only. */
export function countProcs(args: string[], env?: string): number {
	if (linux) {
		return pids().filter((pid) => {
			try {
				const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
				return args.every((a) => cmd.includes(a)) && (!env || readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(env));
			} catch { return false; }
		}).length;
	}
	// -E appends the environment after the arguments; words are split on spaces, good enough for test values.
	const out = execFileSync("ps", [...(env ? ["-E"] : []), "-axww", "-o", "command="], { encoding: "utf8" });
	return out.split("\n").filter((l) => {
		const words = l.split(" ");
		return args.every((a) => words.includes(a)) && (!env || words.includes(env));
	}).length;
}
