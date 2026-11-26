// Agent adapters: what runs the sessions. An agent reports its sessions in one environment of a host,
// reaching that environment only through the HostAdapter interface. Agents know nothing about keys or windows.
import type { AgentSession } from "../core/types.ts";
import type { HostAdapter } from "../hosts/host.ts";

export interface SetupResult {
	ok: boolean;
	changed?: boolean;
	error?: string;
}

/** Where a feed reports to. */
export interface FeedSink {
	/** The agent's full current session list in this environment. */
	snapshot(sessions: AgentSession[]): void;
	/** Proof of life: at least every 180 s while the feed is healthy. */
	heartbeat(): void;
	/** Something worth a line in the plugin log (e.g. an error the watcher printed). */
	log(msg: string): void;
	/** The feed ended. Called once. */
	exit(code: number | null): void;
}

/** How long a feed keeps sessions its agent has already forgotten (Codex unloads finished threads): the deck's X. */
export interface FeedOptions {
	retainMs(): number;
}

export interface Feed {
	stop(): void;
}

export interface AgentAdapter {
	readonly id: string;
	/** Shell test that succeeds when the agent is installed in an environment (e.g. `command -v claude`). */
	readonly detectCmd: string;
	/** One-off, best-effort setup in an environment. The feed works without it. */
	setup?(host: HostAdapter, env: string): Promise<SetupResult>;
	start(host: HostAdapter, env: string, opts: FeedOptions, sink: FeedSink): Feed;
	/** Command that attaches a terminal to one session, run in the environment. */
	attachArgv(id: string): string[];
}
