// Key images: 144×144 SVG data URIs. Session keys: one colour per state, sandbox + session name as text. Overview
// keys: environment, an icon and the agent, coloured by the agent's health.
import type { KeyState } from "./core/types.ts";
import type { AgentHealth } from "./core/watcher.ts";
import { readSvg } from "./core/svg.ts";

export interface KeyView {
	state: KeyState | "empty";
	/** Top line: where the session runs (the host adapter's label for its environment). */
	label?: string;
	name?: string;
}

const STYLE: Record<KeyView["state"], { bg: string; fg: string; label: string }> = {
	working: { bg: "#1f6feb", fg: "#ffffff", label: "working" },
	blocked: { bg: "#d29922", fg: "#1b1300", label: "blocked" },
	done: { bg: "#238636", fg: "#ffffff", label: "done" },
	failed: { bg: "#da3633", fg: "#ffffff", label: "failed" },
	stopped: { bg: "#6e2b2b", fg: "#ffdcdc", label: "stopped" },
	offline: { bg: "#30363d", fg: "#8b949e", label: "offline" },
	empty: { bg: "#000000", fg: "#000000", label: "" }, // black like an unused key: an LCD key's darkest colour
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Greedy word wrap into at most `lines` lines of `width` chars; last line ellipsised. */
export function wrap(text: string, width: number, lines: number): string[] {
	const out: string[] = [];
	let cur = "";
	for (const word of text.split(/\s+/).filter(Boolean)) {
		const w = word.length > width ? word.slice(0, width - 1) + "…" : word;
		if (!cur) cur = w;
		else if (cur.length + 1 + w.length <= width) cur += " " + w;
		else {
			out.push(cur);
			cur = w;
		}
	}
	if (cur) out.push(cur);
	if (out.length > lines) {
		out.length = lines;
		const last = out[lines - 1];
		out[lines - 1] = (last.length >= width ? last.slice(0, width - 1) : last) + "…";
	}
	return out;
}

// The parts every key is drawn from. Sizes are for 144 px; most keys show 72–96 px, so text is drawn about a third
// larger than it reads. `fill`: a colour of its own, else the key's text colour.
const fillAttr = (fill?: string) => (fill ? ` fill="${fill}"` : "");
const background = (fill: string, rounded = true) => `<rect width="144" height="144"${rounded ? ` rx="16"` : ""} fill="${fill}"/>`;
// The two rows sit symmetrically: in OpenDeck's font (Liberation Sans, measured with resvg) the top row's tall letters
// start 13.25 below the top edge and the bottom row's baseline is 13.25 above the bottom edge.
/** Top row: where (the environment's label). */
const topRow = (text: string, fill?: string) => `<text x="72" y="27" font-size="19" font-weight="600" opacity="0.85"${fillAttr(fill)}>${esc(wrap(text, 12, 1)[0] ?? "")}</text>`;
/** A line of the middle (a session's name), at `y`. */
const middleLine = (text: string, y: number, fill?: string) => `<text x="72" y="${y}" font-size="21"${fillAttr(fill)}>${esc(text)}</text>`;
/** Bottom row: the session's state, or the agent. */
const bottomRow = (text: string, fill?: string) => `<text x="72" y="130.5" font-size="18" font-weight="700"${fillAttr(fill)}>${esc(wrap(text, 13, 1)[0] ?? "")}</text>`;
const toImage = (parts: string[], fill?: string) => {
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><g font-family="sans-serif" text-anchor="middle"${fillAttr(fill)}>${parts.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
};

export function renderKey(v: KeyView): string {
	const st = STYLE[v.state];
	// Empty: a full square, no rounded corners, so nothing but black reaches the key.
	const parts: string[] = [background(st.bg, v.state !== "empty")];
	if (v.state !== "empty") {
		parts.push(topRow(v.label ?? ""));
		// Three lines fill the space between the rows evenly (≈ 11 above, ≈ 11 below with descenders).
		wrap(v.name ?? "", 11, 3).forEach((line, i) => parts.push(middleLine(line, 54 + i * 24)));
		parts.push(bottomRow(st.label));
	}
	return toImage(parts, st.fg);
}

/** An overview key: where (top row), an icon, and which agent (bottom row). Black unless something is wrong; it never
 *  mirrors its sessions' states. */
export interface OverviewView {
	/** Where (the host adapter's label for the environment); undefined: the key is not set up yet. */
	label?: string;
	/** Agent name (bottom row). */
	agent?: string;
	/** A whole SVG document: the agent's own icon, or the key's custom one. Drawn in currentColor where it uses it. */
	icon?: string;
	health?: AgentHealth;
	/** Sessions the agent knows there; shown as a small bubble when set. */
	count?: number;
	/** Shown instead of the agent name for a moment (e.g. "stopping…"). */
	note?: string;
}

/** Colours per health, all from the session keys' STYLE. Offline and online share the black of an unused key: only a
 *  problem colours it. Online's icon is working's blue, offline's is offline's grey text. `live`: the agent answers,
 *  so a coloured icon keeps its colours; otherwise it is drawn in grey. */
const HEALTH: Record<AgentHealth, { bg: string; text: string; icon: string; live: boolean }> = {
	offline: { bg: STYLE.empty.bg, text: STYLE.working.fg, icon: STYLE.offline.fg, live: false },
	online: { bg: STYLE.empty.bg, text: STYLE.working.fg, icon: STYLE.working.bg, live: true },
	crashed: { bg: STYLE.failed.bg, text: STYLE.failed.fg, icon: STYLE.failed.fg, live: false },
	problem: { bg: STYLE.blocked.bg, text: STYLE.blocked.fg, icon: STYLE.blocked.fg, live: true },
};

/** Icon box: centred on the key's centre (72, 72), 96 × 64, between the rows (the top row's baseline ≈ y 27, the bottom
 *  row's tall letters from ≈ y 117). Not square: an icon keeps its aspect ratio, so a square one is 64 × 64 and a wide
 *  logo gets up to 96 of width instead of being shrunk to fit 64. */
const ICON = { x: 24, y: 40, width: 96, height: 64 };

/** An SVG document (see core/svg.ts) placed in a box as a nested <svg>, at its own aspect ratio, centred; undefined if
 *  it isn't one. */
export function placeSvg(doc: string, x: number, y: number, width: number, height = width): string | undefined {
	const svg = readSvg(doc);
	if (!svg) return undefined;
	const paint = svg.paint.map(([k, v]) => ` ${k}="${esc(v)}"`).join("");
	return `<svg x="${x}" y="${y}" width="${width}" height="${height}" viewBox="${esc(svg.viewBox)}" preserveAspectRatio="xMidYMid meet"${paint}>${svg.body}</svg>`;
}

export function renderOverview(v: OverviewView): string {
	const h = HEALTH[v.health ?? "offline"];
	const parts = [background(h.bg)];
	const icon = v.icon ? placeSvg(v.icon, ICON.x, ICON.y, ICON.width, ICON.height) : undefined;
	if (v.label === undefined) {
		// In the session name's font, in offline's grey.
		parts.push(middleLine("set up", 70, STYLE.offline.fg), middleLine("in settings", 94, STYLE.offline.fg));
	} else {
		// Rows as on a session key: where on top, which agent at the bottom; the icon between them. currentColor is the
		// health colour; a coloured icon is drawn in grey while the agent doesn't answer.
		parts.push(topRow(v.label, h.text));
		// A single-colour icon (drawn in currentColor) is simply tinted. A coloured one keeps its colours while the agent
		// answers; otherwise it goes grey, and dim on black so it reads as off.
		if (icon) {
			const coloured = !/currentColor/i.test(v.icon!);
			const grey = h.live || !coloured ? "" : ` filter="url(#ov-grey)"${h.bg === STYLE.empty.bg ? ` opacity="0.6"` : ""}`;
			if (grey) parts.push(`<defs><filter id="ov-grey"><feColorMatrix type="saturate" values="0"/></filter></defs>`);
			parts.push(`<g color="${h.icon}" fill="${h.icon}"${grey}>${icon}</g>`);
		}
		parts.push(bottomRow(v.note ?? v.agent ?? "", h.text));
		if (v.count !== undefined) {
			const n = v.count > 99 ? "99+" : String(v.count);
			parts.push(`<circle cx="108" cy="48" r="17" fill="${STYLE.offline.bg}" stroke="${h.bg}" stroke-width="3"/>`);
			parts.push(`<text x="108" y="${n.length > 2 ? 53 : 55}" font-size="${n.length > 2 ? 14 : 19}" font-weight="700" fill="${STYLE.working.fg}">${n}</text>`);
		}
	}
	return toImage(parts);
}
