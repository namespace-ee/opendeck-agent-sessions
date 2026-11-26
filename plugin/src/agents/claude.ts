// Claude Code agent. Feed: watcher/deck-watch.sh, sent as `bash -c <script>` into the environment, prints
// snapshots of `claude agents --json --all`. Setup: watcher/install-hooks.sh merges nudge hooks into
// ~/.claude/settings.json so changes show within a second. Attach: `claude attach <id>`.
import { createInterface } from "node:readline";
import { parseWatcherLine } from "../core/claude.ts";
import type { HostAdapter } from "../hosts/host.ts";
import type { AgentAdapter, Feed, FeedOptions, FeedSink, SetupResult } from "./agent.ts";

export interface ClaudeScripts {
	/** watcher/deck-watch.sh */
	watcher: string;
	/** watcher/install-hooks.sh */
	installHooks: string;
}

export interface ClaudeOptions {
	/** Watcher refresh and heartbeat interval (default 180 s; each refresh costs the sandbox ~0.24 s CPU).
	 *  Passed to the watcher as DECK_REFRESH, in whole seconds. */
	heartbeatMs?: number;
}

export class ClaudeAgent implements AgentAdapter {
	readonly id = "claude";
	readonly detectCmd = "command -v claude";
	readonly heartbeatMs: number;
	private readonly scripts: ClaudeScripts;

	constructor(scripts: ClaudeScripts, opts: ClaudeOptions = {}) {
		this.scripts = scripts;
		this.heartbeatMs = Math.max(1, Math.round((opts.heartbeatMs ?? 180_000) / 1000)) * 1000;
	}

	async setup(host: HostAdapter, env: string): Promise<SetupResult> {
		// The first exec into an idle sandbox can take 5–6 s: a longer budget than a plain listing.
		const r = await host.run(env, ["bash", "-c", this.scripts.installHooks, "install-hooks", "install"], 20);
		try {
			return JSON.parse(r.stdout.trim().split("\n").pop() ?? "") as SetupResult;
		} catch {
			return { ok: false, error: `exit ${r.code}: ${r.stderr.trim().slice(0, 200)}` };
		}
	}

	start(host: HostAdapter, env: string, _opts: FeedOptions, sink: FeedSink): Feed {
		// The watcher prints a line at least every DECK_REFRESH s: set it here so it can't drift from heartbeatMs.
		const p = host.spawn(env, ["env", `DECK_REFRESH=${this.heartbeatMs / 1000}`, "bash", "-c", this.scripts.watcher]);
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
