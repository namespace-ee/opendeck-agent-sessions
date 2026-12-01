// Builds the plugin and zips dist/<PLUGIN_ID>.sdPlugin into dist/<PLUGIN_ID>.zip, the release asset OpenDeck installs.
import { createWriteStream, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import yazl from "yazl";
import { PLUGIN_ID } from "./build.mjs";

const dist = join(import.meta.dirname, "dist");
const root = join(dist, `${PLUGIN_ID}.sdPlugin`);
const zip = new yazl.ZipFile();
const add = (dir) => {
	for (const name of readdirSync(dir).sort()) {
		const path = join(dir, name);
		const st = statSync(path);
		if (st.isDirectory()) add(path);
		else zip.addFile(path, relative(dist, path), { mode: st.mode, mtime: new Date(0) });
	}
};
add(root);
zip.end();
const out = join(dist, `${PLUGIN_ID}.zip`);
await pipeline(zip.outputStream, createWriteStream(out));
console.log(out);
