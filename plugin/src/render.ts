// Key images: 144×144 SVG data URIs. One colour per state, sandbox + session name as text.
import type { KeyState } from "./core/types.ts";
import type { Overview } from "./core/slots.ts";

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

/** The Sessions key (experiment, design E3 in docs/experiments/sessions-key.md): lit when a press has work to do,
 *  quiet when it hasn't.
 *  - Something to place: a solid blue key (yellow while a blocked session is hidden), "+N" large, the total above
 *    and the hidden count below.
 *  - Nothing to place: a dark key in grey that says why: all on keys, deck full (with the hidden count), or no
 *    sessions. A blocked session hidden on a full deck keeps a yellow border: it still needs you. */
export function renderOverview(o: Overview): string {
	const text = (y: number, size: number, weight: number, fill: string, s: string | number) =>
		`<text x="72" y="${y}" font-size="${size}" font-weight="${weight}" fill="${fill}">${s}</text>`;
	const sessions = (n: number) => `${n} session${n === 1 ? "" : "s"}`;
	const parts: string[] = [];
	if (o.place > 0) {
		const bg = o.alert ? STYLE.blocked.bg : STYLE.working.bg;
		const fg = o.alert ? STYLE.blocked.fg : "#ffffff";
		parts.push(`<rect width="144" height="144" rx="16" fill="${bg}"/>`);
		parts.push(text(32, 18, 600, fg, sessions(o.total)), text(90, 60, 800, fg, `+${o.place}`), text(124, 18, 600, fg, `of ${o.hidden} hidden`));
	} else {
		const dim = "#8b949e";
		parts.push(`<rect width="144" height="144" rx="16" fill="#0d1117"/>`);
		if (o.alert) parts.push(`<rect x="4" y="4" width="136" height="136" rx="13" fill="none" stroke="${STYLE.blocked.bg}" stroke-width="8"/>`);
		if (o.total === 0) parts.push(text(84, 20, 600, dim, "no sessions"));
		else if (o.hidden > 0) parts.push(text(70, 46, 700, dim, o.total), text(100, 18, 600, dim, "deck full"), text(124, 18, 600, dim, `${o.hidden} hidden`));
		else parts.push(text(78, 50, 700, dim, o.total), text(112, 18, 600, dim, "all on keys"));
	}
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144"><g font-family="sans-serif" text-anchor="middle">${parts.join("")}</g></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/** The Sessions key right after a press that placed sessions: a green check and "N placed". */
export function renderPlaced(n: number): string {
	const green = "#3fb950";
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">` +
		`<rect width="144" height="144" rx="16" fill="#0d1117"/>` +
		`<path d="M44 70l18 18 38-40" fill="none" stroke="${green}" stroke-width="12" stroke-linecap="round" stroke-linejoin="round"/>` +
		`<text x="72" y="126" font-family="sans-serif" text-anchor="middle" font-size="20" font-weight="700" fill="${green}">${n} placed</text></svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}
