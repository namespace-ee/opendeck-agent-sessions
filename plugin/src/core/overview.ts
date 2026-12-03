// Overview keys: one key per target (a host's environment and one agent) that opens the agent's own overview of
// its sessions there (`claude agents`, `codex agents`) and shows how its harness is doing. Pure: settings validation.
import { originKey, type Origin } from "./types.ts";
import { readSvg } from "./svg.ts";

/** One overview key's own settings (OpenDeck keeps them with the key). Everything else is plugin-wide. */
export interface OverviewSettings {
	/** Host adapter id ("" = not set up yet). */
	host: string;
	/** Environment of that host: a sandbox name, or "local". */
	env: string;
	/** Agent adapter id. */
	agent: string;
	/** Show how many sessions the agent knows there, while it is online. */
	count: boolean;
	/** Directory the overview starts in, where it dispatches new sessions. This computer only; "" = home. */
	folder: string;
	/** A custom icon: a whole SVG document (e.g. the project's); "" = the agent's own. */
	icon: string;
}

export const EMPTY_OVERVIEW: OverviewSettings = { host: "", env: "", agent: "", count: false, folder: "", icon: "" };

/** Largest custom icon kept with a key (OpenDeck stores key settings in its profile JSON). */
export const ICON_MAX_BYTES = 32 * 1024;

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/** Takes what is valid from `input` over `base`; returns what was rejected. A host or agent we don't have is
 *  rejected; an environment the host doesn't list (yet) is accepted: a sandbox can be created later. A folder is
 *  kept only for `localHostIds`, hosts whose environments are this computer. */
export function validateOverview(
	input: unknown,
	base: OverviewSettings,
	hostIds: readonly string[],
	agentIds: readonly string[],
	localHostIds: readonly string[],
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
	if ("icon" in v) {
		if (v.icon === "" || (typeof v.icon === "string" && Buffer.byteLength(v.icon) <= ICON_MAX_BYTES && readSvg(v.icon))) out.icon = v.icon;
		else rejected.push(`icon must be an SVG file of at most ${ICON_MAX_BYTES / 1024} KB, or empty for the agent's own`);
	}
	if (!localHostIds.includes(out.host)) out.folder = "";
	return { settings: out, rejected };
}

/** Settings as stored with a key: anything malformed falls back to empty (the key then asks to be set up). */
export function readOverview(stored: unknown, hostIds: readonly string[], agentIds: readonly string[], localHostIds: readonly string[]): OverviewSettings {
	return validateOverview(stored, EMPTY_OVERVIEW, hostIds, agentIds, localHostIds).settings;
}

/** Set up enough to open something. */
export const isComplete = (s: OverviewSettings): boolean => !!(s.host && s.env && s.agent);

/** The window (and its handle) belongs to the target: keys with the same target share it. */
export const targetKey = (s: OverviewSettings): string => originKey(s as Origin);
