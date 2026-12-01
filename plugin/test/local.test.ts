// Local host: one environment, always running; commands get the per-user install directories on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalHost, localPath } from "../src/hosts/local.ts";

test("localPath: the user's PATH first, then the usual install dirs and Node's own, each once", () => {
	assert.equal(localPath("/usr/bin:/opt/x", "/home/u", "/opt/node/bin/node"), "/usr/bin:/opt/x:/home/u/.local/bin:/home/u/.npm-global/bin:/home/u/bin:/usr/local/bin:/opt/homebrew/bin:/bin:/opt/node/bin");
	assert.equal(localPath("", "/h", "/usr/bin/node"), "/h/.local/bin:/h/.npm-global/bin:/h/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin");
});

test("one environment, always running; commands and attach windows run under that PATH", async () => {
	const h = new LocalHost("/plugin/watcher", "/p");
	const lists: unknown[] = [];
	h.watch((envs) => lists.push(envs));
	assert.deepEqual(lists, [[{ name: "local", status: "running" }]]);
	assert.equal(await h.watcherDir(), "/plugin/watcher", "the watcher runs from the plugin's own watcher/, in place");
	assert.equal(h.label(), "local");
	assert.deepEqual(h.interactiveArgv("local", ["claude", "attach", "x"]), ["env", "PATH=/p", "claude", "attach", "x"]);
});
