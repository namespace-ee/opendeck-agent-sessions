// Builds dist/<PLUGIN_ID>.sdPlugin: bundled plugin, manifest, agent watchers (watcher/), icons.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const MANIFEST_ID = "ee.namespace.agent-sessions";
export const PLUGIN_ID = process.env.DECK_PLUGIN_ID ?? MANIFEST_ID;
const out = join(here, "dist", `${PLUGIN_ID}.sdPlugin`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "bin"), { recursive: true });
await build({
	entryPoints: [join(here, "src/plugin.ts")],
	outfile: join(out, "bin/plugin.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node20",
	logLevel: "warning",
});
writeFileSync(join(out, "manifest.json"), readFileSync(join(here, "manifest.json"), "utf8").replaceAll(`"${MANIFEST_ID}.`, `"${PLUGIN_ID}.`));
mkdirSync(join(out, "watcher"));
for (const f of ["env.sh", "claude.sh", "codex.sh", "claude-notify.cjs"]) cpSync(join(here, "../watcher", f), join(out, "watcher", f));
cpSync(join(here, "icons"), join(out, "icons"), { recursive: true });
cpSync(join(here, "pi"), join(out, "pi"), { recursive: true });
console.log(out);
