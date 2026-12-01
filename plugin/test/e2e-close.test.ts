// End to end: OpenDeck closing the plugin's connection (it quit, or reloads the plugin) ends the plugin and everything
// it started: the sbx events stream and the environment watcher. Run `npm run build` first (npm test does).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeOpenDeck, countProcs, holders } from "./harness.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fake = resolve(here, "../../dev/fake");
const UUID = "ee.namespace.agent-sessions.sdPlugin";
const pluginDir = resolve(here, "../dist", UUID);

const tmp = mkdtempSync(join(tmpdir(), "deck-e2e-close-"));
const home = join(tmp, "home");
const agentsFile = join(tmp, "agents.json");
const log = join(tmp, "fake.log");
const fifo = join(tmp, "claude-watch.fifo");
mkdirSync(home);
writeFileSync(agentsFile, JSON.stringify([{ id: "aaaa1111", sessionId: "aaaa1111-uuid", name: "task", startedAt: 1, state: "working", kind: "background", status: "busy", cwd: "/x" }]));

let od: FakeOpenDeck | undefined;
after(async () => od?.stop());

test("OpenDeck closes the connection: the plugin exits and leaves no sbx events or watcher behind", async () => {
	od = new FakeOpenDeck(pluginDir, UUID, {
		...process.env,
		HOME: home,
		DECK_SBX: join(fake, "sbx"),
		DECK_UI: "plasma6",
		DECK_KONSOLE: join(fake, "konsole"),
		DECK_QDBUS: join(fake, "qdbus6"),
		DECK_FAKE_AGENTS: agentsFile,
		DECK_FAKE_LOG: log,
		DECK_FIFO: fifo,
	}, { settings: { hosts: { local: false } } });
	await od.start();
	od.placeGrid(1, 1);
	const streams = () => countProcs([`sbx-events:${log}`]);
	await od.waitFor(() => holders(fifo) > 0 && streams() === 1, 8000, "watcher and sbx events running");

	od.disconnect();
	assert.equal(await od.exited(5000), 0, "the plugin exits, cleanly");
	const end = Date.now() + 5000;
	while ((holders(fifo) > 0 || streams() > 0) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
	assert.equal(holders(fifo), 0, "watcher gone");
	assert.equal(streams(), 0, "sbx events gone");
});
