// sbx host: parsing of `sbx ls --format json` and `sbx inspect <sandbox> --json`.
import type { Clients, EnvInfo } from "./lifetime.ts";

/** `sessions` from `sbx inspect --json` (v0.50: a number). Anything else is unknown, never thrown. */
export function parseSbxInspect(json: string): Clients {
	try {
		const n = (JSON.parse(json) as { sessions?: unknown })?.sessions;
		return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
	} catch {
		return null;
	}
}

/** Parses `sbx ls --format json`. Throws on malformed output so the caller can keep the last good list. */
export function parseSbxLs(json: string): EnvInfo[] {
	const v = JSON.parse(json) as unknown;
	if (!Array.isArray(v)) throw new Error("sbx ls: expected a JSON array");
	return v
		.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof (r as { name?: unknown }).name === "string")
		.map((r) => ({
			name: r.name as string,
			status: typeof r.status === "string" ? r.status : "unknown",
			lastUsedAt: typeof r.last_used_at === "string" ? Date.parse(r.last_used_at) || 0 : 0,
		}));
}
