// Claude Code agent: a line agent. Its sessions come through the environment watcher (watcher/claude.sh:
// `claude agents --json --all`, read when the files it is built from change). Attach: `claude attach <id>`;
// overview: `claude agents`.
import { parseClaudeSessions } from "../core/claude.ts";
import type { AgentSession } from "../core/types.ts";
import type { LineAgent } from "./agent.ts";

export class ClaudeAgent implements LineAgent {
	readonly id = "claude";
	readonly kind = "line";
	readonly name = "Claude Code";

	sessions(raw: unknown): AgentSession[] {
		return parseClaudeSessions(raw);
	}

	attachArgv(id: string): string[] {
		return ["claude", "attach", id];
	}

	/** Agent view: every background session; new ones are dispatched in its working directory. */
	overviewArgv(): string[] {
		return ["claude", "agents"];
	}

	/** The supervisor runs on demand ("transient"): plain `daemon stop` refuses it, --any stops it (measured, 2.1.335). */
	stopArgv(): string[] {
		return ["claude", "daemon", "stop", "--any"];
	}
}
