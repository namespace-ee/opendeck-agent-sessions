// Local host: one environment, always running; commands get the per-user install directories on PATH.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { LocalHost, localPath } from "../src/hosts/local.ts";
import { SbxHost } from "../src/hosts/sbx.ts";
import type { HostAdapter } from "../src/hosts/host.ts";

test("localPath: the user's PATH first, then the usual install dirs and Node's own, each once", () => {
	assert.equal(localPath("/usr/bin:/opt/x", "/home/u", "/opt/node/bin/node"), "/usr/bin:/opt/x:/home/u/.local/bin:/home/u/.npm-global/bin:/home/u/bin:/usr/local/bin:/bin:/opt/node/bin");
	assert.equal(localPath("", "/h", "/usr/bin/node"), "/h/.local/bin:/h/.npm-global/bin:/h/bin:/usr/local/bin:/usr/bin:/bin");
});

test("one environment, always running, never idle-stopped; commands and attach windows run under that PATH", async () => {
	const h = new LocalHost("/p");
	assert.deepEqual(await h.list(), [{ name: "local", status: "running", lastUsedAt: 0 }]);
	assert.equal(h.policy.idleStop, false);
	assert.equal((h as HostAdapter).clients, undefined, "nothing to count: the deck never asks");
	assert.equal(h.label(), "local");
	assert.deepEqual(h.interactiveArgv("local", ["claude", "attach", "x"]), ["env", "PATH=/p", "claude", "attach", "x"]);
});

test("attach runs in the session's directory, locally and in a sandbox; one that is gone is left out", () => {
	const dir = tmpdir();
	assert.deepEqual(new LocalHost("/p").interactiveArgv("local", ["claude", "attach", "x"], dir), ["env", "-C", dir, "PATH=/p", "claude", "attach", "x"]);
	assert.deepEqual(new LocalHost("/p").interactiveArgv("local", ["claude", "attach", "x"], "/no/such/dir"), ["env", "PATH=/p", "claude", "attach", "x"]);
	assert.deepEqual(new SbxHost("sbx").interactiveArgv("sb", ["claude", "attach", "x"], dir), ["sbx", "exec", "-it", "-w", dir, "sb", "claude", "attach", "x"]);
	assert.deepEqual(new SbxHost("sbx").interactiveArgv("sb", ["claude", "attach", "x"], "/no/such/dir"), ["sbx", "exec", "-it", "sb", "claude", "attach", "x"]);
});
