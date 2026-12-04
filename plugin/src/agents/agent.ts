// Agent adapters: what runs the sessions. Every agent has a part in the environment watcher (watcher/<id>.sh),
// which says whether it is up. A line agent's sessions come through that watcher; a stream agent opens a
// channel of its own while it is up. Agents reach an environment only through the HostAdapter interface and
// know nothing about keys or windows.
import type { AgentSession } from "../core/types.ts";
import type { HostAdapter } from "../hosts/host.ts";

/** Where a channel reports to. */
export interface ChannelSink {
	/** The agent's full current session list in this environment. */
	snapshot(sessions: AgentSession[]): void;
	/** Proof of life: at least every `heartbeatMs` of the agent while the channel is healthy. */
	heartbeat(): void;
	log(msg: string): void;
	/** The channel ended. Called once. */
	exit(code: number | null): void;
}

/** How long a channel keeps sessions its agent has already forgotten (Codex unloads finished threads): the deck's X. */
export interface ChannelOptions {
	retainMs(): number;
}

export interface Channel {
	stop(): void;
	/** Stops one session's running work; the session itself is kept. Rejects if nothing was stopped (refused, nothing
	 *  running, channel ended). */
	stopSession(id: string): Promise<void>;
}

interface AgentBase {
	/** Also names its part of the environment watcher, watcher/<id>.sh, which defines `<id>_probe` and the
	 *  agent's other hooks (env.sh sources it for every id in DECK_AGENTS). */
	readonly id: string;
	/** For people: overview key and its window title. */
	readonly name: string;
	/** Command that attaches a terminal to one session, run in the environment. */
	attachArgv(id: string): string[];
	/** The agent's own interactive overview of its sessions, run in the environment (overview key). */
	overviewArgv(): string[];
	/** Stops the agent's harness (supervisor, daemon) in the environment; its sessions keep their state. */
	stopArgv(): string[];
}

/** Its sessions come in the environment watcher's `snap` lines. */
export interface LineAgent extends AgentBase {
	readonly kind: "line";
	sessions(raw: unknown): AgentSession[];
	/** Command that stops one session, run in the environment; the session itself is kept (it can be attached again). */
	stopSessionArgv(id: string): string[];
}

/** Has a channel of its own, opened while the environment watcher reports it up. */
export interface StreamAgent extends AgentBase {
	readonly kind: "stream";
	/** Longest gap between a healthy channel's heartbeats; one silent for 2 × this + 30 s is closed. */
	readonly heartbeatMs: number;
	open(host: HostAdapter, env: string, opts: ChannelOptions, sink: ChannelSink): Channel;
}

export type AgentAdapter = LineAgent | StreamAgent;
