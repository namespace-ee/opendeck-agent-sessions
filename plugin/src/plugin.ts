// Entry point, started by OpenDeck: node bin/plugin.mjs -port P -pluginUUID U -registerEvent registerPlugin -info JSON
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { OpenDeckClient, parseLaunchArgs } from "./opendeck.ts";
import { Controller, type Persisted } from "./controller.ts";
import { SbxHost } from "./hosts/sbx.ts";
import { LocalHost, localPath } from "./hosts/local.ts";
import type { HostAdapter } from "./hosts/host.ts";
import { ClaudeAgent } from "./agents/claude.ts";
import { CodexAgent } from "./agents/codex.ts";
import { Plasma6Ui } from "./ui/plasma6.ts";
import { MacUi, pickTerminal } from "./ui/macos.ts";
import type { UiAdapter } from "./ui/ui.ts";

export const ACTION_SUFFIX = ".session";
/** Overview key: opens an agent's own overview (`claude agents`, `codex agents`) in one environment. */
export const OVERVIEW_SUFFIX = ".overview";

// Started from the desktop, OpenDeck may hand us a bare PATH: find sbx, tar and osascript where the user's shell would.
process.env.PATH = localPath();

const args = parseLaunchArgs(process.argv);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pluginId = args.pluginUUID.replace(/\.sdPlugin$/, "");
const actionUUID = pluginId + ACTION_SUFFIX;
const overviewUUID = pluginId + OVERVIEW_SUFFIX;

// Composition root: one UI, the hosts, the agents. Each is replaceable on its own.
// Each can be turned off in the settings panel.
// The environment watcher: watcher/ (copied as is into the plugin by build.mjs), run in place here, copied into sandboxes.
const watcher = join(root, "watcher");
const hosts: HostAdapter[] = [new SbxHost(process.env.DECK_SBX ?? "sbx", watcher), new LocalHost(watcher)];
const agents = [
	new ClaudeAgent(),
	new CodexAgent({
		clientVersion: (JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as { Version?: string }).Version ?? "0",
		pingMs: Number(process.env.DECK_CODEX_PING_MS) || undefined,
	}),
];
// The UI follows the platform: macOS → its terminals (chosen in the settings panel; automatic: DECK_TERMINAL, else
// see pickTerminal), else Plasma 6. DECK_UI overrides
// (plasma6 or macos; the end-to-end tests run plasma6 with fakes everywhere).
const uiKind = process.env.DECK_UI ?? (process.platform === "darwin" ? "macos" : "plasma6");
const ui: UiAdapter =
	uiKind === "macos"
		? new MacUi({ terminal: await pickTerminal(), osascript: process.env.DECK_OSASCRIPT ?? "osascript" })
		: new Plasma6Ui({ konsole: process.env.DECK_KONSOLE ?? "konsole", qdbus: process.env.DECK_QDBUS ?? "qdbus6" });

// Each agent's icon for its overview keys: icons/agents/<agent>.svg, one-colour (currentColor), read once.
const agentIcons = new Map<string, string>();
for (const a of agents) {
	try {
		agentIcons.set(a.id, readFileSync(join(root, "icons", "agents", `${a.id}.svg`), "utf8"));
	} catch {} // the renderer shows none
}

const client = new OpenDeckClient(args);
let persistTimer: ReturnType<typeof setTimeout> | undefined;
let pending: Persisted | undefined;

const controller = new Controller({
	now: () => Date.now(),
	setImage: (c, img) => client.setImage(c, img),
	setKeySettings: (c, s) => client.setSettings(c, s),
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
	hosts,
	agents,
	ui,
	panelsStale: (contexts) => {
		for (const c of contexts) toPanel(overviewUUID, c);
	},
	agentIcon: (id) => agentIcons.get(id),
});

/** The settings panel's view: settings (hosts on/off included), and the hosts and terminals it can offer. An
 *  overview key's panel also gets the key's own settings and what it can point at. */
function toPanel(action: string, context: string, extra: { saved?: boolean; error?: string } = {}): void {
	const key = action === overviewUUID ? controller.getOverview(context) : undefined;
	client.sendToPropertyInspector(action, context, {
		type: "settings",
		settings: controller.getSettings(),
		hosts: controller.hostChoices(),
		terminals: controller.terminalChoices(),
		...(key && { key, choices: controller.envChoices() }),
		...extra,
	});
}

let loaded = false;
client.on((e) => {
	if (e.event === "didReceiveGlobalSettings") {
		if (!loaded) {
			loaded = true;
			controller.load((e.payload?.settings ?? {}) as Persisted);
		}
		return;
	}
	if ((e.action !== actionUUID && e.action !== overviewUUID) || !e.context) return;
	const overview = e.action === overviewUUID;
	switch (e.event) {
		case "willAppear":
			if (overview) controller.overviewAppeared(e.context, e.payload?.settings);
			else if (e.payload?.coordinates) controller.keyAppeared(e.context, e.payload.coordinates.row, e.payload.coordinates.column);
			break;
		case "willDisappear":
			if (overview) controller.overviewDisappeared(e.context);
			else controller.keyDisappeared(e.context);
			break;
		case "didReceiveSettings":
			if (overview) controller.overviewStored(e.context, e.payload?.settings);
			break;
		case "keyDown":
			controller.keyDown(e.context);
			break;
		case "keyUp":
			controller.keyUp(e.context);
			break;
		case "propertyInspectorDidAppear":
			if (overview) controller.overviewPanel(e.context, true);
			toPanel(e.action, e.context);
			break;
		case "propertyInspectorDidDisappear":
			if (overview) controller.overviewPanel(e.context, false);
			break;
		case "sendToPlugin": {
			const p = (e.payload ?? {}) as { type?: string; settings?: unknown; key?: unknown };
			if (p.type === "set") {
				const r = controller.updateSettings(p.settings);
				toPanel(e.action, e.context, { saved: !r.error, error: r.error });
			} else if (p.type === "setKey" && overview) {
				const r = controller.setOverview(e.context, p.key);
				toPanel(e.action, e.context, { saved: !!r && !r.error, error: r?.error });
			} else if (p.type === "get") {
				toPanel(e.action, e.context);
			}
			break;
		}
	}
});

// OpenDeck stops us with SIGTERM or by closing the connection. Either way, stop our children first: Node doesn't when
// it exits, and their tie to us (tiedArgv, stdin) is then only the fallback for a crash or SIGKILL.
const shutdown = () => {
	controller.stop();
	process.exit(0);
};
process.on("SIGTERM", shutdown);
client.onClose = shutdown;

await client.connect();
client.getGlobalSettings();
// If the host never answers getGlobalSettings, start with defaults.
setTimeout(() => {
	if (!loaded) {
		loaded = true;
		controller.load({});
	}
}, 3000).unref();
