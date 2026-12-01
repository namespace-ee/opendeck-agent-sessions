// sbx host: the sandbox list from `sbx events`, through a fake sbx that prints a snapshot and ends.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SbxHost } from "../src/hosts/sbx.ts";
import { tiedArgv } from "../src/sys/proc.ts";
import type { EnvInfo } from "../src/hosts/host.ts";

test("a stream that ends (daemon restart) leaves every sandbox unknown until the next snapshot", async () => {
	const sbx = join(mkdtempSync(join(tmpdir(), "sbx-")), "sbx");
	writeFileSync(sbx, `#!/bin/sh\necho '{"action":"started","sandbox_name":"deck","type":"sandbox.lifecycle"}'\necho '{"action":"complete","type":"sync"}'\n`, { mode: 0o755 });
	const lists: EnvInfo[][] = [];
	const logs: string[] = [];
	const stop = new SbxHost(sbx, "/w").watch((envs) => lists.push(envs), (m) => logs.push(m));
	const end = Date.now() + 3000;
	while (lists.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
	stop();
	assert.deepEqual(lists, [[{ name: "deck", status: "running" }], [{ name: "deck", status: "unknown" }]]);
	assert.deepEqual(logs, ["sbx events ended (0), reconnecting every 5 s"]);
});

test("tiedArgv: setpriv where it exists (Linux), else the stdin lifeline shell", () => {
	assert.deepEqual(tiedArgv(["sbx", "events"], true), ["setpriv", "--pdeathsig", "TERM", "sbx", "events"]);
	const sh = tiedArgv(["sbx", "events"], false);
	assert.deepEqual([sh[0], sh[1], ...sh.slice(3)], ["/bin/sh", "-c", "sh", "sbx", "events"]);
});
