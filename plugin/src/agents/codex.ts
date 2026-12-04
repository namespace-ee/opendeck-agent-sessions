// Codex agent: a stream agent. watcher/codex.sh reports it up while its daemon answers; the channel is then
// `codex app-server proxy`, which relays the daemon's socket (WebSocket, JSON-RPC) over stdio. The channel reads
// loaded threads, then follows the broadcast status notifications. Attach: `codex resume <id> --remote unix://`
// (reloads an unloaded thread; closing the window leaves the thread running). Stop one session: interrupt its turn in
// progress (the thread stays, idle).
import { randomBytes } from "node:crypto";
import { CodexModel, type ThreadInfo } from "../core/codex.ts";
import { RpcClient } from "../core/jsonrpc.ts";
import { OP, WsDecoder, encodeFrame, upgradeRequest } from "../core/wsframe.ts";
import type { HostAdapter } from "../hosts/host.ts";
import type { Proc } from "../sys/proc.ts";
import type { Channel, ChannelOptions, ChannelSink, StreamAgent } from "./agent.ts";

export interface CodexOptions {
	/** clientInfo.version sent at initialize. */
	clientVersion: string;
	/** Re-list loaded threads and send a heartbeat this often (default 180 s). */
	refreshMs?: number;
	/** Ping this often (default 15 s): the proxy notices a dead daemon only when we write. */
	pingMs?: number;
}

export class CodexAgent implements StreamAgent {
	readonly id = "codex";
	readonly kind = "stream";
	readonly name = "Codex";
	readonly heartbeatMs: number;
	private readonly opts: CodexOptions;

	constructor(opts: CodexOptions) {
		this.opts = opts;
		this.heartbeatMs = opts.refreshMs ?? 180_000;
	}

	open(host: HostAdapter, env: string, opts: ChannelOptions, sink: ChannelSink): Channel {
		return new CodexChannel(host.spawn(env, ["codex", "app-server", "proxy"]), sink, opts, this.opts, this.heartbeatMs);
	}

	attachArgv(id: string): string[] {
		return ["codex", "resume", id, "--remote", "unix://"];
	}

	/** Agent command center. Without --remote it uses the daemon and starts it if there is none (as `codex` does),
	 *  which then stays up: the environment watcher reports Codex up and its channel opens. */
	overviewArgv(): string[] {
		return ["codex", "agents"];
	}

	stopArgv(): string[] {
		return ["codex", "app-server", "daemon", "stop"];
	}
}

class CodexChannel implements Channel {
	private readonly dec = new WsDecoder();
	private readonly rpc: RpcClient;
	private readonly model: CodexModel;
	private timer: ReturnType<typeof setInterval> | undefined;
	private pinger: ReturnType<typeof setInterval> | undefined;
	private last = "";
	private refreshing = false;
	private ended = false;
	private readonly p: Proc;
	private readonly sink: ChannelSink;
	private readonly cfg: CodexOptions;

	private readonly heartbeatMs: number;

	constructor(p: Proc, sink: ChannelSink, opts: ChannelOptions, cfg: CodexOptions, heartbeatMs: number) {
		this.heartbeatMs = heartbeatMs;
		this.p = p;
		this.sink = sink;
		this.cfg = cfg;
		this.model = new CodexModel(() => opts.retainMs());
		this.rpc = new RpcClient((text) => this.write(OP.text, Buffer.from(text)));
		p.stdout.on("data", (d: Buffer) => this.onData(d));
		p.onExit((code) => {
			this.ended = true;
			this.clearTimers();
			this.rpc.failAll("channel ended");
			sink.exit(code);
		});
		p.stdin.write(upgradeRequest(randomBytes(16).toString("base64")));
	}

	stop(): void {
		this.clearTimers();
		this.p.stop(); // the proxy reads EOF and exits
	}

	/** Interrupts the thread's turn in progress (the latest turn: the list is newest first by default). None: rejects,
	 *  as nothing was stopped. */
	async stopSession(id: string): Promise<void> {
		if (this.ended) throw new Error("channel ended");
		const turns = await this.rpc.request<{ data?: Array<{ id: string; status?: string }> }>("thread/turns/list", { threadId: id, limit: 1, itemsView: "notLoaded" });
		const turn = turns?.data?.[0];
		if (turn?.status !== "inProgress") throw new Error("no turn in progress");
		await this.rpc.request("turn/interrupt", { threadId: id, turnId: turn.id });
	}

	private clearTimers(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.pinger) clearInterval(this.pinger);
	}

	private write(op: number, payload: Buffer): void {
		if (!this.ended) this.p.stdin.write(encodeFrame(op, payload, randomBytes(4)));
	}

	private onData(d: Buffer): void {
		for (const ev of this.dec.push(d)) {
			if (ev.t === "open") {
				this.pinger = setInterval(() => this.write(OP.ping, Buffer.alloc(0)), this.cfg.pingMs ?? 15_000);
				this.pinger.unref?.();
				void this.boot();
			} else if (ev.t === "text") this.onText(ev.data);
			else if (ev.t === "ping") this.write(OP.pong, ev.data);
			else if (ev.t === "close") this.fail("daemon closed the connection");
			else if (ev.t === "error") this.fail(ev.msg);
		}
	}

	private async boot(): Promise<void> {
		try {
			const init = await this.rpc.request<{ userAgent?: string }>("initialize", {
				clientInfo: { name: "opendeck-agent-sessions", version: this.cfg.clientVersion },
				capabilities: { experimentalApi: true },
			});
			this.sink.log(`connected to ${init?.userAgent ?? "codex app-server"}`);
			this.rpc.notify("initialized");
			// Finished TUI threads the daemon already unloaded, for what is left of their retention.
			const recent = await this.rpc.request<{ data?: ThreadInfo[] }>("thread/list", { limit: 50, sortKey: "updated_at" });
			this.model.seedRecent(recent?.data ?? [], Date.now());
			await this.refresh();
			this.timer = setInterval(() => void this.refresh(), this.heartbeatMs);
			this.timer.unref?.();
		} catch (err) {
			this.fail(`start failed: ${String(err)}`);
		}
	}

	/** Loaded threads → reconcile → read the unknown ones → snapshot if changed → heartbeat. */
	private async refresh(): Promise<void> {
		if (this.refreshing || this.ended) return;
		this.refreshing = true;
		try {
			const ids: string[] = [];
			let cursor: string | null | undefined;
			do {
				const page = await this.rpc.request<{ data?: string[]; nextCursor?: string | null }>("thread/loaded/list", cursor ? { cursor } : {});
				ids.push(...(page?.data ?? []));
				cursor = page?.nextCursor;
			} while (cursor);
			await this.read(this.model.reconcile(ids, Date.now()));
			this.emit();
			this.sink.heartbeat();
		} catch (err) {
			if (!this.ended) this.sink.log(`refresh failed: ${String(err)}`);
		} finally {
			this.refreshing = false;
		}
	}

	private async read(ids: string[]): Promise<void> {
		for (const id of ids) {
			try {
				const r = await this.rpc.request<{ thread?: ThreadInfo }>("thread/read", { threadId: id });
				if (r?.thread) this.model.upsert(r.thread, Date.now());
			} catch {
				// archived or deleted meanwhile: the next refresh no longer lists it
			}
		}
	}

	private onText(text: string): void {
		const m = this.rpc.handle(text);
		if (m.t !== "notification") return;
		const want = this.model.notify(m.method, m.params, Date.now());
		if (want.length) void this.read(want).then(() => this.emit());
		else this.emit();
	}

	private emit(): void {
		const sessions = this.model.sessions(Date.now());
		const json = JSON.stringify(sessions);
		if (json === this.last) return;
		this.last = json;
		this.sink.snapshot(sessions);
	}

	private fail(msg: string): void {
		if (this.ended) return;
		this.sink.log(msg);
		this.stop();
	}
}
