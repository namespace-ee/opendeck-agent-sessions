// Fake OpenDeck: a WebSocket server that launches the built plugin the way OpenDeck does
// (-port -pluginUUID -registerEvent -info), acts as a deck of keys, and records what the plugin sends.
import { spawn, type ChildProcess } from "node:child_process";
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

	keyDown(context: string): void {
		this.send({ event: "keyDown", action: this.actionUUID, context, device: "vd", payload: { settings: {}, coordinates: { row: 0, column: 0 } } });
	}
	keyUp(context: string): void {
		this.send({ event: "keyUp", action: this.actionUUID, context, device: "vd", payload: { settings: {}, coordinates: { row: 0, column: 0 } } });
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
	kill9(): void {
		this.proc?.kill("SIGKILL");
	}

	async stop(): Promise<void> {
		this.proc?.kill("SIGTERM");
		if (this.proc && this.proc.exitCode === null) await Promise.race([once(this.proc, "exit"), new Promise((r) => setTimeout(r, 3000))]);
		this.wss.close();
	}
}
