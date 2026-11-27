// Codex agent. Feed: watcher/codex-proxy.sh, sent as `bash -c <script>` into the environment, waits until the
// Codex daemon is up (it never starts one: no daemon, no sessions), then becomes `codex app-server proxy`, which
// relays the daemon's control socket over stdio; the socket speaks WebSocket carrying JSON-RPC. The feed reads
// loaded threads, then follows the broadcast status notifications.
// No setup: nothing is installed in the environment. Attach: `codex resume <id> --remote unix://`
// (reloads an unloaded thread; closing the window leaves the thread running).
import { randomBytes } from "node:crypto";
import { CodexModel, FeedPreamble, type ThreadInfo } from "../core/codex.ts";
import { RpcClient } from "../core/jsonrpc.ts";
import { OP, WsDecoder, encodeFrame, upgradeRequest } from "../core/wsframe.ts";
import type { HostAdapter } from "../hosts/host.ts";
import type { Proc } from "../sys/proc.ts";
import type { AgentAdapter, Feed, FeedOptions, FeedSink } from "./agent.ts";

export interface CodexOptions {
	/** watcher/codex-proxy.sh */
	script: string;
	/** clientInfo.version sent at initialize. */
	clientVersion: string;
	/** Re-list loaded threads and send a heartbeat this often (default 180 s, the deck's feed refresh). While
	 *  the script waits for the daemon it prints a line this often instead. Passed as DECK_REFRESH, whole seconds. */
	refreshMs?: number;
	/** Send a WebSocket ping this often (default 15 s). The proxy doesn't notice its daemon going away (killed,
	 *  stopped, restarted by its self-update) until the client next writes; then it exits, and the feed restarts. */
	pingMs?: number;
}

const WAITING: Record<string, string> = {
	none: "waiting for the Codex daemon (no socket: no Codex session has started)",
	down: "waiting for the Codex daemon (its socket is left over; nothing answers)",
};

export class CodexAgent implements AgentAdapter {
	readonly id = "codex";
	readonly detectCmd = "command -v codex";
	readonly heartbeatMs: number;
	private readonly opts: CodexOptions;

	constructor(opts: CodexOptions) {
		this.opts = opts;
		this.heartbeatMs = Math.max(1, Math.round((opts.refreshMs ?? 180_000) / 1000)) * 1000;
	}

	start(host: HostAdapter, env: string, opts: FeedOptions, sink: FeedSink): Feed {
		const p = host.spawn(env, ["env", `DECK_REFRESH=${this.heartbeatMs / 1000}`, "bash", "-c", this.opts.script]);
		return new CodexFeed(p, sink, opts, this.opts, this.heartbeatMs);
	}

	attachArgv(id: string): string[] {
		return ["codex", "resume", id, "--remote", "unix://"];
	}
}

class CodexFeed implements Feed {
	private readonly pre = new FeedPreamble();
	private readonly dec = new WsDecoder();
	/** Last `deck-wait` reason, so a wait that lasts is logged once. */
	private waitingFor = "";
	private readonly rpc: RpcClient;
	private readonly model: CodexModel;
	private timer: ReturnType<typeof setInterval> | undefined;
	private pinger: ReturnType<typeof setInterval> | undefined;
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
			this.clearTimers();
			this.rpc.failAll("feed ended");
			sink.exit(code);
		});
		// The upgrade goes out once the script says the daemon is up (onData): until then it reads stdin for EOF.
	}

	stop(): void {
		this.clearTimers();
		this.p.stop(); // the proxy reads EOF and exits
	}

	private clearTimers(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.pinger) clearInterval(this.pinger);
	}

	private write(op: number, payload: Buffer): void {
		if (!this.ended) this.p.stdin.write(encodeFrame(op, payload, randomBytes(4)));
	}

	private onData(d: Buffer): void {
		const { lines, rest } = this.pre.push(d);
		for (const l of lines) {
			if (l.t === "wait") {
				this.sink.heartbeat(); // the script prints a wait line every heartbeat interval
				if (l.why !== this.waitingFor) this.sink.log(WAITING[l.why] ?? `waiting for the Codex daemon (${l.why})`);
				this.waitingFor = l.why;
			} else if (l.t === "ready") {
				this.p.stdin.write(upgradeRequest(randomBytes(16).toString("base64")));
			} else if (l.t === "error") this.sink.log(`codex-proxy: ${l.msg}`);
			else if (l.line.trim()) this.sink.log(`codex-proxy: ${l.line.slice(0, 200)}`);
		}
		if (rest?.length) this.onProxyData(rest);
	}

	private onProxyData(d: Buffer): void {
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
