// Overview key images: agent, environment, and the count bubble (number, colour by the most urgent state).
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderOverview } from "../src/render.ts";
import { summarize } from "../src/core/overview.ts";
import type { AgentSession, SessionState } from "../src/core/types.ts";

const svg = (img: string) => Buffer.from(img.split(",")[1], "base64").toString();
const texts = (img: string) => [...svg(img).matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
const s = (state: SessionState): AgentSession => ({ id: state, sessionId: state, name: state, startedAt: 0, state });

test("not set up: says so", () => {
	assert.deepEqual(texts(renderOverview({})), ["set up", "in settings"]);
});

test("no count: agent and environment only", () => {
	const img = renderOverview({ agent: "Claude Code", label: "my-sandbox" });
	assert.deepEqual(texts(img), ["Claude Code", "my-sandbox"]);
	assert.doesNotMatch(svg(img), /<circle/);
});

test("bubble: number, coloured by the most urgent state; over 99 shows 99+", () => {
	const blocked = renderOverview({ agent: "Codex", label: "local", count: summarize([s("done"), s("working"), s("blocked")]) });
	assert.deepEqual(texts(blocked), ["Codex", "local", "3"]);
	assert.match(svg(blocked), /<circle[^>]*fill="#d29922"/, "yellow: one waits for you");
	assert.match(svg(renderOverview({ agent: "Codex", count: summarize([s("done"), s("working")]) })), /<circle[^>]*fill="#1f6feb"/, "blue: working");
	assert.match(svg(renderOverview({ agent: "Codex", count: summarize([]) })), /<circle[^>]*fill="#6e7681"/, "grey: nothing running, 0 shown");
	assert.deepEqual(texts(renderOverview({ agent: "Codex", count: { n: 120, tone: "idle" } })).at(-1), "99+");
});

test("text is escaped", () => {
	assert.match(svg(renderOverview({ agent: "A<b>", label: "x&y" })), /A&#60;b&#62;.*x&#38;y/);
});
