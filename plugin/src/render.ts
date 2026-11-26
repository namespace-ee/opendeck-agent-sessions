// Key images: 144×144 SVG data URIs. One colour per state, sandbox + session name as text.
import type { KeyState } from "./core/types.ts";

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
	empty: { bg: "#0d1117", fg: "#30363d", label: "" },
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
	const parts: string[] = [`<rect width="144" height="144" rx="16" fill="${st.bg}"/>`];
	if (v.state !== "empty") {
		parts.push(`<text x="72" y="26" font-size="17" font-weight="600" opacity="0.85">${esc(wrap(v.label ?? "", 14, 1)[0] ?? "")}</text>`);
		wrap(v.name ?? "", 12, 3).forEach((line, i) => parts.push(`<text x="72" y="${60 + i * 22}" font-size="19">${esc(line)}</text>`));
		parts.push(`<text x="72" y="132" font-size="16" font-weight="700">${esc(st.label)}</text>`);
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><g font-family="sans-serif" text-anchor="middle" fill="${st.fg}">${parts.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
