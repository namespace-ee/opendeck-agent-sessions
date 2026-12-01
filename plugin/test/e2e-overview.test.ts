// End to end: the Sessions key (experiment, docs/experiments/sessions-key.md). Finished-at-first-sight sessions get
// no key; the Sessions key counts them and a press puts them on the free keys. Run `npm run build` first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "ee.namespace.agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-overview-"));
const home = join(tmp, "home");
const agentsFile = join(tmp, "agents.json");
mkdirSync(home);
const row = (id: string, startedAt: number, state: string) => ({ id, sessionId: `${id}-uuid`, name: `task ${id}`, startedAt, state, kind: "background", status: "idle", cwd: "/x" });
writeFileSync(agentsFile, JSON.stringify([row("aaaa1111", 1000, "working"), row("bbbb2222", 2000, "done"), row("cccc3333", 3000, "done")]));

let od: FakeOpenDeck;

before(async () => {
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		DECK_SBX: join(fake, "sbx"),
		DECK_UI: "plasma6",
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: join(tmp, "fake.log"),
		DECK_FIFO: join(tmp, "claude-watch.fifo"),
		DECK_DEBOUNCE: "0.05",
	}, { settings: { hosts: { local: false } } });
	await od.start();
	od.placeGrid(1, 3);
	od.placeOverview("ov", 1, 0);
});

after(async () => od?.stop());

test("finished at first sight: no key; the Sessions key counts 3 and offers +2", async () => {
	await od.waitFor(() => od.label("k00") === "working", 8000, "first snapshot");
	assert.equal(od.label("k01"), "");
	assert.equal(od.label("k02"), "");
	await od.waitFor(() => />\+2</.test(od.svg("ov")), 3000, "Sessions key lit, offering +2");
	assert.match(od.svg("ov"), />3 sessions</);
});

test("a short press puts them on the free keys, newest first; nothing left to offer", async () => {
	od.pressOverview("ov");
	await od.waitFor(() => od.label("k01") === "done" && od.label("k02") === "done", 3000, "recalled");
	await od.waitFor(() => />2 placed</.test(od.svg("ov")), 1000, "check: 2 placed");
	assert.match(od.svg("k01"), /cccc3333/, "started last, placed first");
	assert.match(od.svg("k02"), /bbbb2222/);
	assert.equal(od.label("k00"), "working", "the live key untouched");
	await od.waitFor(() => />all on keys</.test(od.svg("ov")), 3000, "then quiet: nothing more to place");
	assert.match(od.stderr, /recalled 2 session\(s\) onto free keys/);
});
