// Overview key images: where (top), an icon tinted by the agent's health, the agent (bottom), an optional count.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { renderOverview, placeSvg } from "../src/render.ts";

const svg = (img: string) => Buffer.from(img.split(",")[1], "base64").toString();
const texts = (img: string) => [...svg(img).matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
const claude = readFileSync(new URL("../icons/agents/claude.svg", import.meta.url), "utf8");
const codex = readFileSync(new URL("../icons/agents/codex.svg", import.meta.url), "utf8");
const bg = (img: string) => svg(img).match(/<rect[^>]*fill="([^"]+)"/)![1];
const tint = (img: string) => svg(img).match(/<g color="([^"]+)"/)?.[1];
const COLOURED = '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="#ff8800"/></svg>';

test("not set up: says so", () => {
	assert.deepEqual(texts(renderOverview({})), ["set up", "in settings"]);
});

test("rows: where on top, the agent at the bottom; no bubble without a count", () => {
	const img = renderOverview({ label: "my-sandbox", agent: "Claude Code", icon: claude, health: "online" });
	assert.deepEqual(texts(img), ["my-sandbox", "Claude Code"]);
	assert.doesNotMatch(svg(img), /<circle/);
});

test("health: black with a grey icon offline, blue online; red crashed; yellow problem", () => {
	const v = { label: "local", agent: "Codex", icon: codex };
	assert.equal(bg(renderOverview({ ...v, health: "offline" })), "#000000");
	assert.equal(tint(renderOverview({ ...v, health: "offline" })), "#8b949e", "offline session keys' grey");
	assert.equal(bg(renderOverview({ ...v, health: "online" })), "#000000");
	assert.equal(tint(renderOverview({ ...v, health: "online" })), "#1f6feb", "working session keys' blue");
	assert.equal(bg(renderOverview({ ...v, health: "crashed" })), "#da3633");
	assert.equal(tint(renderOverview({ ...v, health: "crashed" })), "#ffffff");
	assert.equal(bg(renderOverview({ ...v, health: "problem" })), "#d29922");
	assert.equal(bg(renderOverview(v)), "#000000", "no health: offline");
});

test("a coloured custom icon keeps its colours while live; otherwise greyed, and dimmed on black", () => {
	const v = { label: "proj", agent: "Claude Code", icon: COLOURED };
	assert.doesNotMatch(svg(renderOverview({ ...v, health: "online" })), /ov-grey/);
	assert.match(svg(renderOverview({ ...v, health: "offline" })), /filter="url\(#ov-grey\)" opacity="0.6"/);
	const red = svg(renderOverview({ ...v, health: "crashed" }));
	assert.match(red, /filter="url\(#ov-grey\)"/);
	assert.doesNotMatch(red, /opacity="0.6"/);
	assert.doesNotMatch(svg(renderOverview({ ...v, icon: claude, health: "offline" })), /ov-grey/, "a one-colour icon is just tinted");
});

test("icon box: 96 × 64, centred on the key, for wide and square icons alike", () => {
	const wide = '<svg viewBox="0 0 167 97.5"><path fill="#4881F2" d="M0 0h167v97.5z"/></svg>';
	const out = svg(renderOverview({ label: "local", agent: "Claude Code", icon: wide, health: "online" }));
	assert.match(out, /<svg x="24" y="40" width="96" height="64" viewBox="0 0 167 97.5" preserveAspectRatio="xMidYMid meet">/);
	assert.match(svg(renderOverview({ label: "local", agent: "Codex", icon: codex })), /<svg x="24" y="40" width="96" height="64" viewBox="0 0 24 24"/, "a square icon gets the same box");
});

test("no icon available: rows still drawn", () => {
	assert.deepEqual(texts(renderOverview({ label: "local", agent: "Codex" })), ["local", "Codex"]);
});

test("a note replaces the agent's name", () => {
	assert.deepEqual(texts(renderOverview({ label: "sb", agent: "Codex", icon: codex, note: "stopping…" })), ["sb", "stopping…"]);
});

test("bubble: the number; over 99 shows 99+", () => {
	const v = { label: "local", agent: "Codex", icon: codex, health: "online" as const };
	assert.deepEqual(texts(renderOverview({ ...v, count: 3 })), ["local", "Codex", "3"]);
	assert.match(svg(renderOverview({ ...v, count: 0 })), /<circle/, "0 is shown");
	assert.equal(texts(renderOverview({ ...v, count: 120 })).at(-1), "99+");
});

test("placeSvg: nested with its viewBox; scripts, handlers and external links dropped", () => {
	const out = placeSvg('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><script>x()</script><title>t</title><path onclick="x()" d="M0 0"/><image href="http://evil/x.png"/><use href="#a"/></svg>', 24, 40, 96, 64)!;
	assert.match(out, /^<svg x="24" y="40" width="96" height="64" viewBox="0 0 48 48"/);
	assert.doesNotMatch(out, /script|onclick|evil|<title/);
	assert.match(out, /href="#a"/, "internal references kept");
	assert.match(placeSvg('<svg width="10" height="20"><path/></svg>', 0, 0, 10, 10)!, /viewBox="0 0 10 20"/);
	assert.equal(placeSvg("not svg", 0, 0, 10, 10), undefined);
});

test("placeSvg: the root's paint attributes stay (stroke icons); external url()s and look-alike names don't", () => {
	const out = placeSvg('<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap=\'round\' data-fill="x" opacity="url(http://evil/x)"><path d="M0 0"/></svg>', 0, 0, 10, 10)!;
	assert.match(out, /preserveAspectRatio="xMidYMid meet" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">/);
	assert.doesNotMatch(out, /evil|fill="x"/);
	assert.match(placeSvg('<svg stroke-width="2" width="10" height="20"><path/></svg>', 0, 0, 10, 10)!, /viewBox="0 0 10 20"/, "stroke-width isn't the width");
	assert.match(placeSvg('<svg viewBox="0 0 9 9" fill="url(#g)"><path/></svg>', 0, 0, 10, 10)!, /fill="url\(#g\)"/, "an internal reference stays");
});

test("placeSvg: also drops self-closing and unclosed scripts, href animations, @import and external url()s", () => {
	const out = placeSvg(
		'<svg viewBox="0 0 9 9"><style>@import url(http://evil/a.css); .a{fill:url(http://evil/p)} .b{fill:url(#g)}</style><script src="http://evil/s.js"/><animate attributeName="href" values="http://evil"/><set attributeName="xlink:href" to="x"/><path class="a" style="fill:url(https://evil/q)" d="M0 0"/><script>x()</svg>',
		0, 0, 9, 9,
	)!;
	assert.doesNotMatch(out, /evil|<script|<animate|<set|@import/);
	assert.match(out, /url\(#g\)/, "internal references kept");
	assert.match(out, /<path class="a"/);
});

test("text is escaped", () => {
	assert.match(svg(renderOverview({ agent: "A<b>", label: "x&y" })), /x&#38;y.*A&#60;b&#62;/);
});
