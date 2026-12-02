// Key images: 144×144 SVG data URIs. Session keys: one colour per state, sandbox + session name as text. Overview
// keys: agent, environment and a count bubble.
import type { KeyState } from "./core/types.ts";
import type { CountView } from "./core/overview.ts";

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

export function renderKey(v: KeyView): string {
	const st = STYLE[v.state];
	// Empty: a full square, no rounded corners, so nothing but black reaches the key.
	const parts: string[] = [v.state === "empty" ? `<rect width="144" height="144" fill="${st.bg}"/>` : `<rect width="144" height="144" rx="16" fill="${st.bg}"/>`];
	if (v.state !== "empty") {
		// Sizes are for 144 px; most keys show 72–96 px, so text is drawn about a third larger than it reads.
		parts.push(`<text x="72" y="27" font-size="19" font-weight="600" opacity="0.85">${esc(wrap(v.label ?? "", 12, 1)[0] ?? "")}</text>`);
		wrap(v.name ?? "", 11, 3).forEach((line, i) => parts.push(`<text x="72" y="${58 + i * 24}" font-size="21">${esc(line)}</text>`));
		parts.push(`<text x="72" y="134" font-size="18" font-weight="700">${esc(st.label)}</text>`);
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><g font-family="sans-serif" text-anchor="middle" fill="${st.fg}">${parts.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/** An overview key: the agent, where it runs, and (if counted and known) a bubble with its number of sessions. */
export interface OverviewView {
	/** Agent name; undefined: the key is not set up yet. */
	agent?: string;
	/** Where (the host adapter's label for the environment). */
	label?: string;
	count?: CountView;
}

const BUBBLE: Record<CountView["tone"], { bg: string; fg: string }> = {
	blocked: { bg: STYLE.blocked.bg, fg: STYLE.blocked.fg },
	working: { bg: STYLE.working.bg, fg: STYLE.working.fg },
	idle: { bg: "#6e7681", fg: "#ffffff" },
};

export function renderOverview(v: OverviewView): string {
	const parts = [`<rect x="3" y="3" width="138" height="138" rx="16" fill="#0d1117" stroke="#30363d" stroke-width="6"/>`];
	if (!v.agent) {
		parts.push(`<text x="72" y="66" font-size="20" fill="#8b949e">set up</text>`, `<text x="72" y="92" font-size="20" fill="#8b949e">in settings</text>`);
	} else {
		// A list glyph: what a press opens.
		parts.push(`<path d="M30 36h8M48 36h36M30 52h8M48 52h36M30 68h8M48 68h36" stroke="#58a6ff" stroke-width="7" stroke-linecap="round"/>`);
		parts.push(`<text x="72" y="104" font-size="21" font-weight="600" fill="#e6edf3">${esc(wrap(v.agent, 11, 1)[0] ?? "")}</text>`);
		parts.push(`<text x="72" y="130" font-size="19" fill="#8b949e">${esc(wrap(v.label ?? "", 12, 1)[0] ?? "")}</text>`);
		if (v.count) {
			const b = BUBBLE[v.count.tone];
			const n = v.count.n > 99 ? "99+" : String(v.count.n);
			parts.push(`<circle cx="112" cy="40" r="24" fill="${b.bg}" stroke="#0d1117" stroke-width="4"/>`);
			parts.push(`<text x="112" y="${n.length > 2 ? 47 : 49}" font-size="${n.length > 2 ? 19 : 25}" font-weight="700" fill="${b.fg}">${n}</text>`);
		}
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><g font-family="sans-serif" text-anchor="middle">${parts.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
