// Claude Code agent. Feed: watcher/claude.sh, sent as `bash -c <script>` into the environment, prints
// snapshots of `claude agents --json --all`, read whenever the files that list is built from change.
// Attach: `claude attach <id>`.
import { createInterface } from "node:readline";
import { parseWatcherLine } from "../core/claude.ts";
import type { HostAdapter } from "../hosts/host.ts";
import type { AgentAdapter, Feed, FeedOptions, FeedSink } from "./agent.ts";

export interface ClaudeOptions {
	/** watcher/claude.sh */
	watcher: string;
	/** Watcher heartbeat interval (default 180 s). Also its refresh interval in a sandbox without Node, where
	 *  it can't watch files (each refresh costs ~0.24 s CPU). Passed as DECK_REFRESH, in whole seconds. */
	heartbeatMs?: number;
}

export class ClaudeAgent implements AgentAdapter {
	readonly id = "claude";
	readonly detectCmd = "command -v claude";
	readonly heartbeatMs: number;
	private readonly watcher: string;

	constructor(opts: ClaudeOptions) {
		this.watcher = opts.watcher;
		this.heartbeatMs = Math.max(1, Math.round((opts.heartbeatMs ?? 180_000) / 1000)) * 1000;
	}

	start(host: HostAdapter, env: string, _opts: FeedOptions, sink: FeedSink): Feed {
		// The watcher prints a line at least every DECK_REFRESH s: set it here so it can't drift from heartbeatMs.
		const p = host.spawn(env, ["env", `DECK_REFRESH=${this.heartbeatMs / 1000}`, "bash", "-c", this.watcher]);
		createInterface({ input: p.stdout }).on("line", (line) => {
			const msg = parseWatcherLine(line);
			if (!msg) {
				if (line.trim()) sink.log(`watcher: ${line.slice(0, 200)}`); // e.g. {"t":"error",...}
				sink.heartbeat(); // any line proves the exec is alive
				return;
			}
			if (msg.t === "hb") sink.heartbeat();
			else sink.snapshot(msg.sessions);
		});
		p.onExit((code) => sink.exit(code));
		return { stop: () => p.stop() };
	}

	attachArgv(id: string): string[] {
		return ["claude", "attach", id];
	}
}
