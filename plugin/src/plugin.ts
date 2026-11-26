// Entry point, started by OpenDeck: node bin/plugin.mjs -port P -pluginUUID U -registerEvent registerPlugin -info JSON
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenDeckClient, parseLaunchArgs } from "./opendeck.ts";
import { Controller, type Persisted } from "./controller.ts";
import { installHooks, sbxLs, startWatcher, type SbxConfig } from "./adapters/sbx.ts";
import { closeWindow, focusWindow, isKonsole, openAttach, setAttention, setWindowTitle, windowTitle, type DesktopConfig } from "./adapters/desktop.ts";

export const ACTION_SUFFIX = ".session";

const args = parseLaunchArgs(process.argv);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginId = args.pluginUUID.replace(/\.sdPlugin$/, "");
const actionUUID = pluginId + ACTION_SUFFIX;

const sbxCfg: SbxConfig = {
	sbx: process.env.DECK_SBX ?? "sbx",
	watcherScript: readFileSync(join(root, "scripts/deck-watch.sh"), "utf8"),
	installScript: readFileSync(join(root, "scripts/install-hooks.sh"), "utf8"),
};
const deskCfg: DesktopConfig = {
	konsole: process.env.DECK_KONSOLE ?? "konsole",
	sbx: sbxCfg.sbx,
	qdbus: process.env.DECK_QDBUS ?? "qdbus6",
};

const client = new OpenDeckClient(args);
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let pending: Persisted | undefined;

const controller = new Controller({
	now: () => Date.now(),
	setImage: (c, img) => client.setImage(c, img),
	showAlert: (c) => client.showAlert(c),
	persist: (p) => {
		pending = p;
		persistTimer ??= setTimeout(() => {
			persistTimer = undefined;
			if (pending) client.setGlobalSettings(pending);
		}, 1000);
	},
	log: (m) => {
		console.error(m);
		client.log(m);
	},
	sbxLs: () => sbxLs(sbxCfg),
	installHooks: (sb) => installHooks(sbxCfg, sb),
	startWatcher: (sb, onLine, onExit) => startWatcher(sbxCfg, sb, onLine, onExit),
	isWindow: (pid) => isKonsole(pid),
	openAttach: (sb, id, title) => openAttach(deskCfg, sb, id, title),
	closeWindow: (pid) => closeWindow(pid),
	focusWindow: (pid) => focusWindow(deskCfg, pid),
	setWindowTitle: (pid, title) => setWindowTitle(deskCfg, pid, title),
	setAttention: (pid, on) => setAttention(deskCfg, pid, on),
	windowTitle,
});

let loaded = false;
client.on((e) => {
	if (e.event === "didReceiveGlobalSettings") {
		if (!loaded) {
			loaded = true;
			controller.load((e.payload?.settings ?? {}) as Persisted);
		}
		return;
	}
	if (e.action !== actionUUID || !e.context) return;
	switch (e.event) {
		case "willAppear":
			if (e.payload?.coordinates) controller.keyAppeared(e.context, e.payload.coordinates.row, e.payload.coordinates.column);
			break;
		case "willDisappear":
			controller.keyDisappeared(e.context);
			break;
		case "keyDown":
			controller.keyDown(e.context);
			break;
		case "keyUp":
			controller.keyUp(e.context);
			break;
		case "propertyInspectorDidAppear":
			client.sendToPropertyInspector(actionUUID, e.context, { type: "settings", settings: controller.getSettings() });
			break;
		case "sendToPlugin": {
			const p = e.payload ?? {};
			if (p.type === "set") {
				const r = controller.updateSettings(p.settings);
				client.sendToPropertyInspector(actionUUID, e.context, { type: "settings", settings: r.settings, saved: !r.error, error: r.error });
			} else if (p.type === "get") {
				client.sendToPropertyInspector(actionUUID, e.context, { type: "settings", settings: controller.getSettings() });
			}
			break;
		}
	}
});

process.on("SIGTERM", () => {
	controller.stop();
	process.exit(0);
});

await client.connect();
client.getGlobalSettings();
// If the host never answers getGlobalSettings, start with defaults.
setTimeout(() => {
	if (!loaded) {
		loaded = true;
		controller.load({});
	}
}, 3000).unref();
