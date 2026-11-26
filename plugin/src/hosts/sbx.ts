// sbx host: Docker sandboxes. Spec: wrap every short call as `timeout --foreground -k 2 <t> sbx …`;
// a feed is one long-lived `sbx exec -i <sandbox> …` whose liveness the controller tracks by heartbeat.
import { parseSbxLs } from "../core/sbx.ts";
import type { EnvInfo } from "../core/lifetime.ts";
import { run, spawnProc, type Proc, type RunResult } from "../sys/proc.ts";
import type { HostAdapter, HostPolicy } from "./host.ts";

export class SbxHost implements HostAdapter {
	readonly id = "sbx";
	/** Sandboxes stop on their own when nothing holds them; agents may install their hooks. */
	readonly policy: HostPolicy = { idleStop: true, agentSetup: "auto" };
	private readonly sbx: string;

	/** @param sbx the sbx binary (DECK_SBX overrides, e.g. a fake for tests) */
	constructor(sbx: string) {
		this.sbx = sbx;
	}

	async list(): Promise<EnvInfo[]> {
		const r = await run([this.sbx, "ls", "--format", "json"], { timeoutSec: 5, killAfterSec: 2, foreground: true });
		if (r.code !== 0) throw new Error(`sbx ls failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
		return parseSbxLs(r.stdout);
	}

	label(env: string): string {
		return env;
	}

	run(env: string, argv: string[], timeoutSec: number): Promise<RunResult> {
		return run([this.sbx, "exec", "-i", env, ...argv], { timeoutSec, killAfterSec: 2, foreground: true });
	}

	spawn(env: string, argv: string[]): Proc {
		return spawnProc([this.sbx, "exec", "-i", env, ...argv]);
	}

	interactiveArgv(env: string, argv: string[]): string[] {
		return [this.sbx, "exec", "-it", env, ...argv];
	}
}
