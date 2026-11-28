// `sbx events --json sandbox.lifecycle`: one started/stopped line per sandbox, a sync line, then changes
// (docs/research/host-side.md §8).
import type { EnvInfo } from "../hosts/host.ts";

export class SbxLifecycle {
	private readonly status = new Map<string, EnvInfo["status"]>();
	private synced = false;

	/** The whole list once the snapshot is complete, then on every change. */
	line(raw: string): EnvInfo[] | undefined {
		let e: { type?: unknown; action?: unknown; sandbox_name?: unknown };
		try {
			e = JSON.parse(raw);
		} catch {
			return undefined;
		}
		if (e?.type === "sync" && e.action === "complete") {
			this.synced = true;
			return this.list();
		}
		if (e?.type !== "sandbox.lifecycle" || typeof e.sandbox_name !== "string") return undefined;
		const name = e.sandbox_name;
		const before = this.status.get(name);
		if (e.action === "started") this.status.set(name, "running");
		else if (e.action === "stopped") this.status.set(name, "stopped");
		else if (e.action === "created") this.status.set(name, before ?? "stopped");
		else if (e.action === "deleted") this.status.delete(name);
		else return undefined;
		return this.synced && this.status.get(name) !== before ? this.list() : undefined;
	}

	private list(): EnvInfo[] {
		return [...this.status].sort(([a], [b]) => a.localeCompare(b)).map(([name, status]) => ({ name, status }));
	}
}
