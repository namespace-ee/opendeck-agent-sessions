// Overview keys: one key per target (a host's environment and one agent) that opens the agent's own overview of
// its sessions there (`claude agents`, `codex agents`). Pure: settings validation and the count's summary.
import { originKey, type AgentSession, type Origin } from "./types.ts";

/** One overview key's own settings (OpenDeck keeps them with the key). Everything else is plugin-wide. */
export interface OverviewSettings {
	/** Host adapter id ("" = not set up yet). */
	host: string;
	/** Environment of that host: a sandbox name, or "local". */
	env: string;
	/** Agent adapter id. */
	agent: string;
	/** Show how many sessions the agent knows there (follows the environment while the key is visible). */
	count: boolean;
	/** Directory the overview starts in, where it dispatches new sessions. This computer only; "" = home. */
	folder: string;
}

export const EMPTY_OVERVIEW: OverviewSettings = { host: "", env: "", agent: "", count: false, folder: "" };

/** Hosts whose environments are this computer: a folder applies only there. */
export const FOLDER_HOSTS: ReadonlySet<string> = new Set(["local"]);

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Takes what is valid from `input` over `base`; returns what was rejected. A host or agent we don't have is
 *  rejected; an environment the host doesn't list (yet) is accepted: a sandbox can be created later. */
export function validateOverview(
	input: unknown,
	base: OverviewSettings,
	hostIds: readonly string[],
	agentIds: readonly string[],
): { settings: OverviewSettings; rejected: string[] } {
	const out = { ...base };
	const rejected: string[] = [];
	if (!input || typeof input !== "object") return { settings: out, rejected };
	const v = input as Record<string, unknown>;
	if ("host" in v) {
		if (typeof v.host === "string" && hostIds.includes(v.host)) out.host = v.host;
		else rejected.push(`host must be one of: ${hostIds.join(", ")}`);
	}
	if ("env" in v) {
		if (typeof v.env === "string" && ENV_NAME.test(v.env)) out.env = v.env;
		else rejected.push("environment must be a sandbox name (letters, digits, . _ -)");
	}
	if ("agent" in v) {
		if (typeof v.agent === "string" && agentIds.includes(v.agent)) out.agent = v.agent;
		else rejected.push(`agent must be one of: ${agentIds.join(", ")}`);
	}
	if ("count" in v) {
		if (typeof v.count === "boolean") out.count = v.count;
		else rejected.push("count must be true or false");
	}
	if ("folder" in v) {
		if (v.folder === "" || (typeof v.folder === "string" && v.folder.startsWith("/") && v.folder.length <= 1024 && !v.folder.includes("\0"))) out.folder = v.folder;
		else rejected.push("folder must be an absolute path, or empty for the home directory");
	}
	if (!FOLDER_HOSTS.has(out.host)) out.folder = "";
	return { settings: out, rejected };
}

/** Settings as stored with a key: anything malformed falls back to empty (the key then asks to be set up). */
export function readOverview(stored: unknown, hostIds: readonly string[], agentIds: readonly string[]): OverviewSettings {
	return validateOverview(stored, EMPTY_OVERVIEW, hostIds, agentIds).settings;
}

/** Set up enough to open something. */
export const isComplete = (s: OverviewSettings): boolean => !!(s.host && s.env && s.agent);

/** The window (and its handle) belongs to the target: keys with the same target share it. */
export const targetKey = (s: OverviewSettings): string => originKey(s as Origin);

/** The count bubble: how many sessions, and the most urgent state among them. */
export interface CountView {
	n: number;
	tone: "blocked" | "working" | "idle";
}

export function summarize(sessions: readonly AgentSession[]): CountView {
	const tone = sessions.some((s) => s.state === "blocked") ? "blocked" : sessions.some((s) => s.state === "working") ? "working" : "idle";
	return { n: sessions.length, tone };
}
