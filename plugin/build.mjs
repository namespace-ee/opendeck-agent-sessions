// Builds dist/<PLUGIN_ID>.sdPlugin: bundled plugin, manifest, in-sandbox scripts (watcher/), icons.
import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ID = process.env.DECK_PLUGIN_ID ?? "dev.opendeck-agent-sessions";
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
writeFileSync(join(out, "manifest.json"), readFileSync(join(here, "manifest.json"), "utf8").replaceAll("__PLUGIN_ID__", PLUGIN_ID));
mkdirSync(join(out, "scripts"));
for (const f of ["deck-watch.sh", "install-hooks.sh", "codex-proxy.sh"]) cpSync(join(here, "../watcher", f), join(out, "scripts", f));
cpSync(join(here, "icons"), join(out, "icons"), { recursive: true });
cpSync(join(here, "pi"), join(out, "pi"), { recursive: true });
console.log(out);
