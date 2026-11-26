// Codex agent. Feed: `codex app-server proxy` relays the daemon's control socket over stdio; the socket speaks
// WebSocket carrying JSON-RPC. The feed reads loaded threads, then follows the broadcast status notifications.
// No setup: nothing is installed in the environment. Attach: `codex resume <id> --remote unix://`
// (reloads an unloaded thread; closing the window leaves the thread running).
import { randomBytes } from "node:crypto";
import { CodexModel, type ThreadInfo } from "../core/codex.ts";
import { RpcClient } from "../core/jsonrpc.ts";
import { OP, WsDecoder, encodeFrame, upgradeRequest } from "../core/wsframe.ts";
import type { HostAdapter } from "../hosts/host.ts";
import type { Proc } from "../sys/proc.ts";
import type { AgentAdapter, Feed, FeedOptions, FeedSink } from "./agent.ts";

/** Starts the daemon if no TUI has yet (idempotent, ~0.35 s), then relays its socket. */
const PROXY_CMD = "codex app-server daemon start >/dev/null 2>&1; exec codex app-server proxy";

export interface CodexOptions {
	/** clientInfo.version sent at initialize. */
	clientVersion: string;
	/** Re-list loaded threads and send a heartbeat this often (default 180 s, the deck's feed refresh). */
	refreshMs?: number;
}

export class CodexAgent implements AgentAdapter {
	readonly id = "codex";
	readonly detectCmd = "command -v codex";
	readonly heartbeatMs: number;
	private readonly opts: CodexOptions;

	constructor(opts: CodexOptions) {
		this.opts = opts;
		this.heartbeatMs = opts.refreshMs ?? 180_000;
	}

	start(host: HostAdapter, env: string, opts: FeedOptions, sink: FeedSink): Feed {
		return new CodexFeed(host.spawn(env, ["sh", "-c", PROXY_CMD]), sink, opts, this.opts, this.heartbeatMs);
	}

	attachArgv(id: string): string[] {
		return ["codex", "resume", id, "--remote", "unix://"];
	}
}

class CodexFeed implements Feed {
	private readonly dec = new WsDecoder();
	private readonly rpc: RpcClient;
	private readonly model: CodexModel;
	private timer: ReturnType<typeof setInterval> | undefined;
	private last = "";
	private refreshing = false;
	private ended = false;
	private readonly p: Proc;
	private readonly sink: FeedSink;
	private readonly cfg: CodexOptions;

	private readonly heartbeatMs: number;

	constructor(p: Proc, sink: FeedSink, opts: FeedOptions, cfg: CodexOptions, heartbeatMs: number) {
		this.heartbeatMs = heartbeatMs;
		this.p = p;
		this.sink = sink;
		this.cfg = cfg;
		this.model = new CodexModel(() => opts.retainMs());
		this.rpc = new RpcClient((text) => this.write(OP.text, Buffer.from(text)));
		p.stdout.on("data", (d: Buffer) => this.onData(d));
		p.onExit((code) => {
			this.ended = true;
			if (this.timer) clearInterval(this.timer);
			this.rpc.failAll("feed ended");
			sink.exit(code);
		});
		p.stdin.write(upgradeRequest(randomBytes(16).toString("base64")));
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.p.stop(); // the proxy reads EOF and exits
	}

	private write(op: number, payload: Buffer): void {
		if (!this.ended) this.p.stdin.write(encodeFrame(op, payload, randomBytes(4)));
	}

	private onData(d: Buffer): void {
		for (const ev of this.dec.push(d)) {
			if (ev.t === "open") void this.boot();
			else if (ev.t === "text") this.onText(ev.data);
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
