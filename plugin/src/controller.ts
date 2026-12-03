// Glue between OpenDeck events, the pure core and the adapters. Talks to hosts, agents and the UI only
// through their interfaces: nothing here knows sbx, Claude, Codex, Konsole or KWin. Per environment: one
// watcher (watcher/env.sh with every agent's fragment), plus a channel per stream agent while it is up.
// While a session key is visible, hosts are followed and every running environment watched. Otherwise only what a
// visible overview key counts is (its host, its environment, its agent); with neither, nothing runs.
import { assign, orderSlots, swapSlots, type SlotMap } from "./core/slots.ts";
import { originKey, type AgentSession, type KeyPos, type Session } from "./core/types.ts";
import { isComplete, readOverview, targetKey, validateOverview, type OverviewSettings } from "./core/overview.ts";
import { renderKey, renderOverview, type KeyView, type OverviewView } from "./render.ts";
import type { EnvInfo, HostAdapter } from "./hosts/host.ts";
import type { AgentAdapter, Channel } from "./agents/agent.ts";
import { parseWatcherLine, type AgentHealth, type AgentState } from "./core/watcher.ts";
import type { Proc } from "./sys/proc.ts";
import { createInterface } from "node:readline";
import type { UiAdapter, WindowRef } from "./ui/ui.ts";

export interface Settings {
	/** Spec: X, e.g. 30 min. A non-live session frees its key after X. */
	timeoutMinutes: number;
	/** Not in spec (default, to confirm): hold at least this long for a long press. */
	longPressMs: number;
	/** Host id → on/off (settings panel). A host missing from it is on. */
	hosts: Record<string, boolean>;
	/** Terminal windows open in, if the UI offers a choice (macOS); "" = automatic. */
	terminal: string;
}
export const DEFAULT_SETTINGS: Settings = { timeoutMinutes: 30, longPressMs: 600, hosts: {}, terminal: "" };

type NumericSetting = Exclude<keyof Settings, "hosts" | "terminal">;

/** Allowed range per numeric setting (the settings panel uses the same limits). */
export const SETTING_LIMITS: Record<NumericSetting, [number, number]> = {
	timeoutMinutes: [1, 1440],
	longPressMs: [200, 3000],
};

/** Keeps known numeric keys with an integer value inside its range, booleans for known host ids (others are
 *  dropped) and a terminal the UI offers ("" = automatic); returns the clean part and what was rejected. */
export function validateSettings(input: unknown, hostIds: readonly string[], terminalIds: readonly string[] = []): { ok: Partial<Settings>; rejected: string[] } {
	const ok: Partial<Settings> = {};
	const rejected: string[] = [];
	if (!input || typeof input !== "object") return { ok, rejected };
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		if (k === "hosts") {
			if (!v || typeof v !== "object" || Array.isArray(v)) {
				rejected.push("hosts must map host ids to true/false");
				continue;
			}
			const hosts: Record<string, boolean> = {};
			for (const [id, on] of Object.entries(v as Record<string, unknown>)) {
				if (!hostIds.includes(id)) continue;
				if (typeof on === "boolean") hosts[id] = on;
				else rejected.push(`hosts.${id} must be true or false`);
			}
			ok.hosts = hosts;
			continue;
		}
		if (k === "terminal") {
			if (v === "" || (typeof v === "string" && terminalIds.includes(v))) ok.terminal = v;
			else rejected.push(`terminal must be one of: ${["automatic", ...terminalIds].join(", ")}`);
			continue;
		}
		const lim = SETTING_LIMITS[k as NumericSetting];
		if (!lim) continue;
		if (typeof v === "number" && Number.isInteger(v) && v >= lim[0] && v <= lim[1]) ok[k as NumericSetting] = v;
		else rejected.push(`${k} must be ${lim[0]}–${lim[1]}`);
	}
	return { ok, rejected };
}

/** What the controller persists in the plugin's global settings. */
export interface Persisted {
	slots?: SlotMap;
	/** sessionId → window handle from the UI adapter */
	windows?: Record<string, WindowRef>;
	settings?: Partial<Settings>;
}

export interface Deps {
	now(): number;
	setImage(context: string, image: string): void;
	/** Stores a key's own settings with the key (OpenDeck's setSettings). */
	setKeySettings(context: string, settings: object): void;
	persist(p: Persisted): void;
	log(msg: string): void;
	hosts: HostAdapter[];
	agents: AgentAdapter[];
	/** The environment watcher prints a line at least this often (default 180 s). */
	watcherRefreshMs?: number;
	/** These overview keys' open settings panels list environments that changed: send them the new list. */
	panelsStale?(contexts: string[]): void;
	/** An agent's own icon (a whole SVG document), for its overview keys. */
	agentIcon?(agent: string): string | undefined;
	/** How long an overview key is held to stop its target (default 3 s). */
	stopHoldMs?: number;
	ui: UiAdapter;
}

/** One agent in one environment. */
interface AgentRun {
	/** originKey: host/env/agent */
	key: string;
	agent: AgentAdapter;
	/** As the environment watcher last reported it; undefined until it has (again). */
	state?: AgentState;
	sessions: AgentSession[];
	/** How its harness is doing, as the watcher last reported it (overview keys); undefined while it isn't reporting. */
	health?: AgentHealth;
	/** `sessions` are current: reported by the watcher (line agent) or the channel (stream agent). */
	online: boolean;
	channel?: Channel;
	/** We closed it (no key visible, agent down). */
	channelStopping?: boolean;
	/** When it ended on its own: reopen only after a backoff. */
	channelExitedAt: number | null;
	/** Channels in a row that ended on their own before reporting sessions: each doubles the reopen backoff. */
	channelFailures: number;
	/** The open channel has reported sessions. */
	channelReported?: boolean;
	channelLastLineAt: number;
}

interface Watcher {
	proc: Proc;
	/** We stopped it on purpose (no key visible, host turned off). */
	stopping: boolean;
	lastLineAt: number;
	/** Agents it was told an overview key shows (`health <agent>`): only those are checked for being logged in. */
	health: Set<string>;
}

/** One environment: one watcher, plus a channel per stream agent that is up. */
interface Env {
	host: HostAdapter;
	info: EnvInfo;
	watcher?: Watcher;
	/** When the watcher ended on its own (exec dropped, hung): restart only after a backoff. */
	watcherExitedAt: number | null;
	agents: AgentRun[];
	/** Last agent states logged, so what holds for many rounds is logged once. */
	agentsNote?: string;
}

const envKey = (e: Env): string => `${e.host.id}/${e.info.name}`;
/** Silent for two heartbeat intervals and this much more: taken as hung. */
const HEARTBEAT_SLACK_MS = 30_000;
const graceMs = (heartbeatMs: number): number => 2 * heartbeatMs + HEARTBEAT_SLACK_MS;
const RESTART_BACKOFF_MS = 5_000;
/** A channel that keeps failing (its daemon answers, its proxy doesn't) is retried at most this rarely. */
const CHANNEL_BACKOFF_MAX_MS = 5 * 60_000;
const channelBackoffMs = (r: AgentRun): number => Math.min(RESTART_BACKOFF_MS * 2 ** Math.max(0, r.channelFailures - 1), CHANNEL_BACKOFF_MAX_MS);
const ROUND_MS = 30_000;
/** An overview key's window is kept among the session windows under this prefix and its target. */
const OVERVIEW_WINDOW = "overview:";
const isOverviewWindow = (k: string): boolean => k.startsWith(OVERVIEW_WINDOW);

export class Controller {
	private keys = new Map<string, KeyPos>();
	/** Overview keys: context → their own settings. */
	private overviews = new Map<string, OverviewSettings>();
	/** Overview keys being pressed: a long press acts on release (the hold may go on to a stop). */
	private overviewPresses = new Map<string, { long: boolean; stopped: boolean; timers: Array<ReturnType<typeof setTimeout>> }>();
	/** Targets being stopped (their keys say so). */
	private stopping = new Set<string>();
	/** Overview keys whose settings panel is open: hosts are followed so it can list their environments. */
	private panels = new Set<string>();
	/** What reconcile() last logged as watched. */
	private interestNote = "";
	private slots: SlotMap = {};
	private windows: Record<string, WindowRef> = {};
	/** What we last told each open window (in memory; after a restart the first update re-sends). */
	private windowShown = new Map<string, { title: string; attention: boolean }>();
	/** Sessions whose window is being opened: presses on them are ignored until it is. */
	private opening = new Set<string>();
	private settings: Settings = { ...DEFAULT_SETTINGS };
	/** By `${host}/${env}`. */
	private envs = new Map<string, Env>();
	private drawn = new Map<string, string>();
	private pressedAt = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> | undefined; long: boolean; chord: boolean }>();
	private chord: { timer: ReturnType<typeof setTimeout> | undefined; fired: boolean } | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private ready = false;
	private hostSummary = new Map<string, string>();
	private unwatch = new Map<string, () => void>();
	private inflight: Promise<void> | undefined;
	private again = false;
	private readonly d: Deps;
	private readonly hostById: Map<string, HostAdapter>;
	private readonly agentById: Map<string, AgentAdapter>;
	private readonly watcherRefreshMs: number;

	constructor(d: Deps) {
		this.d = d;
		this.hostById = new Map(d.hosts.map((h) => [h.id, h]));
		this.agentById = new Map(d.agents.map((a) => [a.id, a]));
		this.watcherRefreshMs = Math.max(1, Math.round((d.watcherRefreshMs ?? 180_000) / 1000)) * 1000;
	}

	/** Called once global settings arrive (or with {} if there are none). */
	load(p: Persisted): void {
		this.windows = p.windows ?? {};
		this.settings = this.merge(DEFAULT_SETTINGS, validateSettings(p.settings, this.hostIds(), this.terminalIds()).ok);
		this.slots = this.withoutDisabledHosts(p.slots ?? {}); // a disabled host's keys must never show, nor attach
		this.ready = true;
		this.d.log(
			`started: ${this.keys.size} key(s) placed, ${Object.keys(this.slots).length} remembered session(s); ` +
				`hosts ${this.d.hosts.map((h) => `${h.id}${this.isEnabled(h.id) ? "" : " (off)"}`).join(", ")}, agents ${this.d.agents.map((a) => a.id).join(", ")}, ui ${this.d.ui.id}; ` +
				`X=${this.settings.timeoutMinutes} min, long press ${this.settings.longPressMs} ms`,
		);
		void this.applyTerminal();
		this.update(); // draw the keys at once (empty or remembered sessions shown offline): don't wait for the hosts
		this.reconcile();
		this.timer = setInterval(() => void this.tick(), ROUND_MS);
		this.timer.unref?.();
	}

	/** Every known host is in `hosts`, on or off, so the panel needs no defaults of its own. */
	getSettings(): Settings {
		return { ...this.settings, hosts: Object.fromEntries(this.hostIds().map((id) => [id, this.isEnabled(id)])) };
	}

	/** The hosts the settings panel offers to turn on and off. */
	hostChoices(): Array<{ id: string; name: string }> {
		return this.d.hosts.map((h) => ({ id: h.id, name: h.name }));
	}

	/** The terminals the settings panel offers (none if the UI has no choice). */
	terminalChoices(): Array<{ id: string; name: string }> {
		return this.d.ui.terminalChoices?.() ?? [];
	}

	private terminalIds(): string[] {
		return this.terminalChoices().map((t) => t.id);
	}

	/** Tells the UI the terminal setting; logs the UI it ends up as. */
	private async applyTerminal(): Promise<void> {
		if (!this.d.ui.setTerminal) return;
		try {
			await this.d.ui.setTerminal(this.settings.terminal);
			this.d.log(`ui ${this.d.ui.id}${this.settings.terminal ? "" : " (automatic)"}`);
		} catch (err) {
			this.d.log(`terminal ${this.settings.terminal || "automatic"} failed: ${String(err)}`);
		}
	}

	private hostIds(): string[] {
		return this.d.hosts.map((h) => h.id);
	}

	private isEnabled(id: string): boolean {
		return this.settings.hosts[id] !== false;
	}

	/** Settings with `next` applied; hosts merge one by one (the panel sends only the one it changed). */
	private merge(base: Settings, next: Partial<Settings>): Settings {
		return { ...base, ...next, hosts: { ...base.hosts, ...next.hosts } };
	}

	private withoutDisabledHosts(slots: SlotMap): SlotMap {
		return Object.fromEntries(Object.entries(slots).filter(([, e]) => this.isEnabled(e.host)));
	}

	/** From the settings panel. Applies at once (timeout, long press, hosts, terminal) and saves. */
	updateSettings(input: unknown): { settings: Settings; error?: string } {
		const { ok, rejected } = validateSettings(input, this.hostIds(), this.terminalIds());
		const wasOn = new Map(this.hostIds().map((id) => [id, this.isEnabled(id)]));
		const terminalBefore = this.settings.terminal;
		this.settings = this.merge(this.settings, ok);
		if (Object.keys(ok).length) this.d.log(`settings: ${JSON.stringify(ok)}`);
		for (const h of this.d.hosts) {
			const on = this.isEnabled(h.id);
			if (on === wasOn.get(h.id)) continue;
			this.d.log(`${h.id}: turned ${on ? "on" : "off"}`);
			if (!on) this.disableHost(h);
		}
		if (this.settings.terminal !== terminalBefore) void this.applyTerminal();
		this.reconcile(); // a host turned on is followed again if a key wants it
		this.update(); // a shorter X frees keys now
		this.save();
		return { settings: this.getSettings(), error: rejected.length ? rejected.join("; ") : undefined };
	}

	/** Turned off in the panel: let go of its environments for good and free its sessions' keys at once. Attach
	 *  windows already open are the user's: they stay, only no longer followed. */
	private disableHost(host: HostAdapter): void {
		this.unwatch.get(host.id)?.();
		this.unwatch.delete(host.id);
		for (const [k, env] of this.envs) {
			if (env.host !== host) continue;
			this.stopEnv(env);
			this.envs.delete(k);
		}
		this.hostSummary.delete(host.id);
		this.slots = this.withoutDisabledHosts(this.slots);
	}

	/** Stops an environment's watcher and channels on purpose (no key visible, host turned off): no restart follows. */
	private stopEnv(env: Env): void {
		for (const r of env.agents) {
			r.state = undefined; // nothing reopens while they all end
			r.health = undefined;
		}
		if (env.watcher) {
			env.watcher.stopping = true;
			env.watcher.proc.stop();
		}
		for (const r of env.agents) this.closeChannel(r);
	}

	/** Still one of ours: not let go of (host turned off) while we were waiting on something. */
	private current(env: Env): boolean {
		return this.envs.get(envKey(env)) === env;
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		for (const off of this.unwatch.values()) off();
		for (const env of this.envs.values()) {
			env.watcher?.proc.stop();
			for (const r of env.agents) r.channel?.stop();
		}
	}

	// ── OpenDeck events ────────────────────────────────────────────────

	keyAppeared(context: string, row: number, column: number): void {
		this.keys.set(context, { context, row, column });
		this.appeared(context);
	}

	keyDisappeared(context: string): void {
		if (!this.keys.delete(context)) return;
		this.disappeared(context);
	}

	/** An overview key; `stored` is its own settings as OpenDeck keeps them. */
	overviewAppeared(context: string, stored: unknown): void {
		this.overviews.set(context, readOverview(stored, this.hostIds(), this.agentIds()));
		this.appeared(context);
	}

	overviewDisappeared(context: string): void {
		if (!this.overviews.delete(context)) return;
		this.panels.delete(context);
		this.disappeared(context);
	}

	private appeared(context: string): void {
		this.drawn.delete(context);
		this.reconcile();
		this.update();
		// A key dragged onto the deck kept the action icon although its image had been sent: OpenDeck can
		// still be setting the new key up when the first setImage arrives. Send it once more shortly after.
		setTimeout(() => {
			if (!this.keys.has(context) && !this.overviews.has(context)) return;
			this.drawn.delete(context);
			this.update();
		}, 500).unref?.();
	}

	private disappeared(context: string): void {
		this.drawn.delete(context);
		this.reconcile();
		this.update();
	}

	/** An overview key's settings, as OpenDeck sends them (didReceiveSettings: changed elsewhere, e.g. a copied key). */
	overviewStored(context: string, stored: unknown): void {
		if (!this.overviews.has(context)) return;
		this.overviews.set(context, readOverview(stored, this.hostIds(), this.agentIds()));
		this.reconcile();
		this.update();
	}

	/** From an overview key's settings panel: applies what is valid at once and stores it with the key. */
	setOverview(context: string, input: unknown): { settings: OverviewSettings; error?: string } | undefined {
		const cur = this.overviews.get(context);
		if (!cur) return undefined;
		const { settings, rejected } = validateOverview(input, cur, this.hostIds(), this.agentIds());
		if (JSON.stringify(settings) !== JSON.stringify(cur)) {
			this.overviews.set(context, settings);
			this.d.setKeySettings(context, settings);
			this.d.log(`overview key: ${targetKey(settings)}${settings.count ? ", counted" : ""}${settings.folder ? ` in ${settings.folder}` : ""}`);
			this.reconcile();
			this.update();
		}
		return { settings, error: rejected.length ? rejected.join("; ") : undefined };
	}

	getOverview(context: string): OverviewSettings | undefined {
		return this.overviews.get(context);
	}

	/** An overview key's settings panel opened or closed: while one is open, enabled hosts are followed for its list. */
	overviewPanel(context: string, open: boolean): void {
		if (open ? !this.overviews.has(context) : !this.panels.has(context)) return;
		if (open) this.panels.add(context);
		else this.panels.delete(context);
		this.reconcile();
	}

	/** Environments the overview panel offers: every one the followed hosts report, with the agents. */
	envChoices(): { hosts: Array<{ id: string; name: string; on: boolean }>; envs: Array<{ host: string; env: string; label: string; status: string }>; agents: Array<{ id: string; name: string }> } {
		return {
			hosts: this.d.hosts.map((h) => ({ id: h.id, name: h.name, on: this.isEnabled(h.id) })),
			envs: [...this.envs.values()]
				.filter((e) => this.isEnabled(e.host.id))
				.map((e) => ({ host: e.host.id, env: e.info.name, label: e.host.label(e.info.name), status: e.info.status }))
				.sort((a, b) => a.host.localeCompare(b.host) || a.env.localeCompare(b.env)),
			agents: this.d.agents.map((a) => ({ id: a.id, name: a.name })),
		};
	}

	private agentIds(): string[] {
		return this.d.agents.map((a) => a.id);
	}

	// ── what runs: hosts followed, environments watched, channels open ──

	/** Overview keys' targets we can follow: each is watched while its key is visible, for its state. */
	private targets(): OverviewSettings[] {
		return [...this.overviews.values()].filter((s) => isComplete(s) && this.hostById.has(s.host) && this.agentById.has(s.agent) && this.isEnabled(s.host));
	}

	private wantsHost(h: HostAdapter): boolean {
		return this.isEnabled(h.id) && (this.keys.size > 0 || this.panels.size > 0 || this.targets().some((s) => s.host === h.id));
	}

	private wantsEnv(env: Env): boolean {
		if (!this.isEnabled(env.host.id)) return false;
		return this.keys.size > 0 || this.targets().some((s) => s.host === env.host.id && s.env === env.info.name);
	}

	private wantsAgent(env: Env, agent: string): boolean {
		if (!this.isEnabled(env.host.id)) return false;
		return this.keys.size > 0 || this.targets().some((s) => s.host === env.host.id && s.env === env.info.name && s.agent === agent);
	}

	/** Brings what runs in line with what the visible keys want: follows or lets go of hosts, stops watchers and
	 *  closes channels nobody wants, and (in a round) starts what is wanted. Called whenever keys, their settings,
	 *  open panels or hosts change; never on a timer. */
	private reconcile(): void {
		if (!this.ready) return;
		const note = this.keys.size > 0 ? "all" : this.targets().map(targetKey).sort().join(", ");
		if (note !== this.interestNote) {
			if (note === "all") this.d.log("a key is visible: watching");
			else if (note) this.d.log(`watching for overview keys: ${note}`);
			else if (this.interestNote) this.d.log("no key visible: stopping everything");
			this.interestNote = note;
		}
		for (const h of this.d.hosts) {
			if (this.wantsHost(h)) this.watchHost(h);
			else this.unfollowHost(h);
		}
		for (const env of this.envs.values()) {
			if (!this.wantsEnv(env)) {
				if (env.watcher || env.agents.some((r) => r.channel)) this.stopEnv(env);
				continue;
			}
			for (const r of env.agents) if (!this.wantsAgent(env, r.agent.id)) this.closeChannel(r);
			this.askHealth(env);
		}
		void this.tick();
	}

	// Presses. One key: short press on release, long press once held for longPressMs.
	// Two keys held together (the second going down before the first's long press fired): both single
	// actions are cancelled; if both are still held longPressMs after the second went down, the two keys
	// swap their sessions (user decision; an exception to "a shown session never moves"). Released
	// earlier, or a third key: nothing happens.
	keyDown(context: string): void {
		if (this.overviews.has(context)) return this.overviewDown(context);
		const held = [...this.pressedAt.entries()];
		const entry = { at: this.d.now(), timer: undefined as ReturnType<typeof setTimeout> | undefined, long: false, chord: false };
		this.pressedAt.set(context, entry);

		if (held.length === 1 && !held[0][1].long && !this.chord) {
			const [other, op] = held[0];
			clearTimeout(op.timer);
			op.chord = entry.chord = true;
			const timer = setTimeout(() => {
				if (this.chord?.timer !== timer) return;
				this.chord.fired = true;
				if (this.pressedAt.has(other) && this.pressedAt.has(context)) this.swapKeys(other, context);
			}, this.settings.longPressMs);
			this.chord = { timer, fired: false };
			return;
		}
		if (held.length >= 1) {
			// a key added to a chord, or a key pressed while another one's long press already fired
			if (this.chord) clearTimeout(this.chord.timer);
			for (const [, p] of held) {
				clearTimeout(p.timer);
				p.chord = true;
			}
			entry.chord = true;
			this.chord ??= { timer: undefined, fired: true };
			return;
		}
		entry.timer = setTimeout(() => {
			if (this.pressedAt.get(context) !== entry || entry.chord) return;
			entry.long = true;
			void this.longPress(context);
		}, this.settings.longPressMs);
	}

	keyUp(context: string): void {
		if (this.overviewPresses.has(context)) return this.overviewUp(context);
		const p = this.pressedAt.get(context);
		this.pressedAt.delete(context);
		if (!p) return;
		clearTimeout(p.timer);
		if (p.chord) {
			if (this.chord && !this.chord.fired) clearTimeout(this.chord.timer); // released before the swap
			if (this.pressedAt.size === 0) this.chord = undefined;
			return;
		}
		if (!p.long) void this.shortPress(context);
	}

	private swapKeys(a: string, b: string): void {
		const ordered = orderSlots([...this.keys.values()]);
		const ia = ordered.findIndex((k) => k.context === a);
		const ib = ordered.findIndex((k) => k.context === b);
		if (ia < 0 || ib < 0) return;
		this.slots = swapSlots(this.slots, ia, ib);
		this.d.log(`swapped keys ${ia} and ${ib}`);
		this.update();
		this.save();
	}

	// ── presses ────────────────────────────────────────────────────────

	private sessionAt(context: string): [string, SlotMap[string]] | undefined {
		const idx = orderSlots([...this.keys.values()]).findIndex((k) => k.context === context);
		if (idx < 0) return undefined;
		return Object.entries(this.slots).find(([, e]) => e.slot === idx);
	}

	private async shortPress(context: string): Promise<void> {
		const hit = this.sessionAt(context);
		if (hit) await this.toWindow(hit[0], false, () => this.open(hit[0]));
	}

	private async longPress(context: string): Promise<void> {
		const hit = this.sessionAt(context);
		if (hit) await this.toWindow(hit[0], true, () => this.open(hit[0]));
	}

	/** A key's window, by its key in `windows`: focus it if it is open, else (or `fresh`: after closing it) open one. */
	private async toWindow(wk: string, fresh: boolean, open: () => Promise<void>): Promise<void> {
		if (this.opening.has(wk)) return;
		const ref = this.windows[wk];
		if (this.d.ui.isOpen(ref)) {
			if (fresh) {
				this.d.ui.close(ref);
				this.windowShown.delete(wk);
			} else {
				try {
					return await this.d.ui.focus(ref);
				} catch (err) {
					this.d.log(`focus failed, opening a new window: ${String(err)}`);
				}
			}
		}
		await open();
	}

	/** Opens a UI terminal for `wk` and keeps its handle; false if none opened. */
	private async openWindow(wk: string, title: string, argv: string[], cwd?: string): Promise<boolean> {
		this.opening.add(wk);
		try {
			const ref = await this.d.ui.open(title, argv, cwd);
			if (ref) this.windows[wk] = ref;
			else delete this.windows[wk];
			return !!ref;
		} catch (err) {
			this.d.log(`open failed: ${String(err)}`);
			delete this.windows[wk];
			return false;
		} finally {
			this.opening.delete(wk);
			this.save();
		}
	}

	/** Attach window = UI terminal running the host's interactive wrapper around the agent's attach command (which starts
	 *  a stopped sandbox, so an offline session can be brought back). */
	private async open(sid: string): Promise<void> {
		const e = this.slots[sid];
		if (!e) return;
		const host = this.hostById.get(e.host);
		const agent = this.agentById.get(e.agent);
		if (!host || !agent) {
			return this.d.log(`${originKey(e)}: no adapter for this session`);
		}
		const title = this.d.ui.windowTitle(host.label(e.env), e.name, e.state);
		if (await this.openWindow(sid, title, host.interactiveArgv(e.env, agent.attachArgv(e.id)))) {
			// Title is set at launch; a window opened on a blocked session needs no attention: you just opened it.
			this.windowShown.set(sid, { title, attention: e.state === "blocked" });
		} else {
			this.d.log(`${originKey(e)}: no attach window opened`);
		}
	}

	// Overview key presses: short = focus its window or open one; long (released after longPressMs) = a fresh window,
	// as on a session key; held stopHoldMs = stop its target. Not part of two-key chords.
	private overviewDown(context: string): void {
		const p = { long: false, stopped: false, timers: [] as Array<ReturnType<typeof setTimeout>> };
		p.timers.push(setTimeout(() => (p.long = true), this.settings.longPressMs));
		p.timers.push(
			setTimeout(() => {
				p.stopped = true;
				void this.stopTarget(context);
			}, this.d.stopHoldMs ?? 3000),
		);
		this.overviewPresses.set(context, p);
	}

	private overviewUp(context: string): void {
		const p = this.overviewPresses.get(context)!;
		this.overviewPresses.delete(context);
		for (const t of p.timers) clearTimeout(t);
		if (!p.stopped) void this.openOverview(context, p.long);
	}

	/** Overview key: focus its target's window, or open the agent's overview there (`fresh`: close that window first).
	 *  The host's interactive wrapper starts a stopped sandbox; the overview starts the agent's harness. A host turned
	 *  off in the settings only stops the state: the key still opens what it is set to. */
	private async openOverview(context: string, fresh: boolean): Promise<void> {
		const s = this.overviews.get(context);
		if (!s || !isComplete(s)) return;
		const host = this.hostById.get(s.host);
		const agent = this.agentById.get(s.agent);
		if (!host || !agent) return this.d.log(`${targetKey(s)}: no adapter for this overview`);
		const wk = OVERVIEW_WINDOW + targetKey(s);
		await this.toWindow(wk, fresh, async () => {
			const title = this.d.ui.windowTitle(host.label(s.env), agent.name, "agents");
			if (!(await this.openWindow(wk, title, host.interactiveArgv(s.env, agent.overviewArgv()), s.folder || undefined))) {
				this.d.log(`${targetKey(s)}: no overview window opened`);
			}
		});
	}

	/** Held stopHoldMs: closes the target's window, then stops the sandbox (host.stop), or where the host can't stop
	 *  its environment (this computer), only the agent's harness. Nothing starts again until a press. */
	private async stopTarget(context: string): Promise<void> {
		const s = this.overviews.get(context);
		if (!s || !isComplete(s)) return;
		const host = this.hostById.get(s.host);
		const agent = this.agentById.get(s.agent);
		const tk = targetKey(s);
		if (!host || !agent || this.stopping.has(tk)) return;
		this.stopping.add(tk);
		this.update();
		const wk = OVERVIEW_WINDOW + tk;
		if (this.d.ui.isOpen(this.windows[wk])) this.d.ui.close(this.windows[wk]);
		delete this.windows[wk];
		try {
			if (host.stop) {
				this.d.log(`${tk}: stopping ${host.label(s.env)}`);
				await host.stop(s.env);
			} else {
				this.d.log(`${tk}: stopping ${agent.name}: ${agent.stopArgv().join(" ")}`);
				await this.runIn(host, s.env, agent.stopArgv());
			}
			this.d.log(`${tk}: stopped`);
		} catch (err) {
			this.d.log(`${tk}: stop failed: ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			this.stopping.delete(tk);
			this.save();
			this.update();
		}
	}

	/** Runs a short command in an environment; rejects on a non-zero exit, or after 30 s. */
	private runIn(host: HostAdapter, env: string, argv: string[]): Promise<void> {
		return new Promise((resolve, reject) => {
			const p = host.spawn(env, argv);
			p.stdout.resume();
			p.stdin.end();
			const timer = setTimeout(() => {
				p.stop();
				reject(new Error(`${argv.join(" ")}: no answer in 30 s`));
			}, 30_000);
			p.onExit((code) => {
				clearTimeout(timer);
				if (code === 0) resolve();
				else reject(new Error(`${argv.join(" ")} exited ${code}`));
			});
		});
	}

	/** Forgets overview windows that are gone (after the UI's refresh), so the handles don't pile up. */
	private pruneOverviewWindows(): void {
		let changed = false;
		for (const [wk, ref] of Object.entries(this.windows)) {
			if (!isOverviewWindow(wk) || this.opening.has(wk) || this.d.ui.isOpen(ref)) continue;
			delete this.windows[wk];
			changed = true;
		}
		if (changed) this.save();
	}

	/** Brings open windows' titles and attention in line with their sessions. */
	private syncWindows(): void {
		for (const [sid, ref] of Object.entries(this.windows)) {
			const e = this.slots[sid];
			if (!e || !this.d.ui.isOpen(ref)) {
				this.windowShown.delete(sid);
				continue;
			}
			const title = this.d.ui.windowTitle(this.label(e.host, e.env), e.name, e.state);
			const attention = e.state === "blocked";
			const shown = this.windowShown.get(sid);
			if (shown?.title !== title) {
				this.d.ui.setTitle(ref, title).catch((err) => this.d.log(`window title failed: ${String(err)}`));
			}
			if (shown ? shown.attention !== attention : attention) {
				this.d.ui.setAttention(ref, attention).catch((err) => this.d.log(`window attention failed: ${String(err)}`));
			}
			this.windowShown.set(sid, { title, attention });
		}
	}

	private label(host: string, env: string): string {
		return this.hostById.get(host)?.label(env) ?? env;
	}

	// ── environments, watchers and channels ────────────────────────────

	/** Rounds never overlap: a call during a round waits for it, and one more round follows. */
	tick(): Promise<void> {
		if (this.inflight) {
			this.again = true;
			return this.inflight;
		}
		this.inflight = (async () => {
			try {
				do {
					this.again = false;
					await this.round();
				} while (this.again);
			} finally {
				this.inflight = undefined; // same step as the last check: no tick() is lost
			}
		})();
		return this.inflight;
	}

	private async round(): Promise<void> {
		const refreshed = await this.d.ui.refresh().then(
			() => true,
			(err) => (this.d.log(`window refresh failed: ${String(err)}`), false),
		);
		if (refreshed) this.pruneOverviewWindows();
		await Promise.all([...this.envs.values()].map((e) => this.keepWatched(e)));
		this.update();
	}

	private async keepWatched(env: Env): Promise<void> {
		const now = this.d.now();
		if (env.watcher && now - env.watcher.lastLineAt > graceMs(this.watcherRefreshMs)) {
			this.d.log(`${envKey(env)}: no heartbeat, restarting watcher`);
			env.watcher.proc.stop(); // its exit handler marks the agents offline and starts the backoff
		}
		for (const r of env.agents) {
			if (r.channel && r.agent.kind === "stream" && now - r.channelLastLineAt > graceMs(r.agent.heartbeatMs)) {
				this.d.log(`${r.key}: no heartbeat, closing channel`);
				r.channel.stop();
			}
		}
		// Not running (stopped, unknown): start nothing (an exec would wake it), stop nothing (its execs end with it).
		if (!this.wantsEnv(env) || env.info.status !== "running") return;
		if (!env.watcher && (env.watcherExitedAt === null || now - env.watcherExitedAt >= RESTART_BACKOFF_MS)) await this.startWatcher(env);
		for (const r of env.agents) this.openChannel(env, r);
	}

	/** Statuses go stale while unfollowed: an exec on an old "running" would wake a stopped sandbox. */
	private unfollowHost(host: HostAdapter): void {
		const off = this.unwatch.get(host.id);
		if (!off) return;
		off();
		this.unwatch.delete(host.id);
		this.hostSummary.delete(host.id);
		for (const env of this.envs.values()) if (env.host === host) env.info = { ...env.info, status: "unknown" };
	}

	private watchHost(host: HostAdapter): void {
		if (this.unwatch.has(host.id)) return;
		this.unwatch.set(host.id, host.watch((list) => this.onHostList(host, list), (msg) => this.d.log(`${host.id}: ${msg}`)));
	}

	private onHostList(host: HostAdapter, list: EnvInfo[]): void {
		if (!this.isEnabled(host.id)) return;
		const summary = list.map((s) => `${s.name}=${s.status}`).join(", ") || "none";
		const listChanged = summary !== this.hostSummary.get(host.id);
		if (listChanged) {
			this.d.log(`${host.id}: ${summary}`);
			this.hostSummary.set(host.id, summary);
		}
		const seen = new Set<string>();
		for (const info of list) {
			const k = `${host.id}/${info.name}`;
			seen.add(k);
			const env: Env = this.envs.get(k) ?? {
				host,
				info,
				watcherExitedAt: null,
				agents: this.d.agents.map((agent) => ({
					key: originKey({ host: host.id, env: info.name, agent: agent.id }),
					agent,
					sessions: [],
					online: false,
					channelExitedAt: null,
					channelFailures: 0,
					channelLastLineAt: 0,
				})),
			};
			env.info = info;
			this.envs.set(k, env);
		}
		for (const [k, env] of this.envs) {
			if (env.host === host && !seen.has(k) && !env.watcher && env.agents.every((r) => !r.channel)) this.envs.delete(k);
		}
		if (listChanged && this.panels.size) this.d.panelsStale?.([...this.panels]);
		void this.tick();
	}

	/** The environment watcher: `bash <dir>/env.sh`, a long-lived command, from the directory its host keeps the
	 *  scripts in (env.sh sources every agent's fragment next to it). Rounds never overlap, so nothing else
	 *  starts one while this waits for the host. */
	private async startWatcher(env: Env): Promise<void> {
		if (!this.current(env)) return;
		let dir: string;
		try {
			dir = await env.host.watcherDir(env.info.name);
		} catch (err) {
			this.d.log(`${envKey(env)}: watcher not started: ${err instanceof Error ? err.message : String(err)}`);
			env.watcherExitedAt = this.d.now(); // try again after the backoff
			return;
		}
		if (!this.current(env) || env.watcher || !this.wantsEnv(env) || env.info.status !== "running") return; // changed while it waited
		const argv = ["env", `DECK_AGENTS=${this.d.agents.map((a) => a.id).join(" ")}`, `DECK_REFRESH=${this.watcherRefreshMs / 1000}`, "bash", `${dir}/env.sh`];
		this.d.log(`${envKey(env)}: starting watcher`);
		const w: Watcher = { proc: env.host.spawn(env.info.name, argv), stopping: false, lastLineAt: this.d.now(), health: new Set() };
		env.watcher = w;
		env.watcherExitedAt = null;
		createInterface({ input: w.proc.stdout }).on("line", (line) => this.onWatcherLine(env, w, line));
		w.proc.onExit((code) => this.onWatcherExit(env, w, code));
		this.askHealth(env);
	}

	/** Tells an environment's watcher which agents overview keys show there, so it checks those are logged in (a
	 *  fork each, rarely); for session keys alone it doesn't. Once told, for the watcher's lifetime. */
	private askHealth(env: Env): void {
		const w = env.watcher;
		if (!w || w.stopping) return;
		for (const s of this.targets()) {
			if (s.host !== env.host.id || s.env !== env.info.name || w.health.has(s.agent)) continue;
			w.health.add(s.agent);
			w.proc.stdin.write(`health ${s.agent}\n`);
		}
	}

	private onWatcherLine(env: Env, w: Watcher, line: string): void {
		if (env.watcher !== w) return;
		w.lastLineAt = this.d.now();
		const m = parseWatcherLine(line);
		if (!m) {
			if (line.trim()) this.d.log(`${envKey(env)}: watcher: ${line.slice(0, 200)}`);
			return;
		}
		if (m.t === "hb") return;
		if (m.t === "agents") {
			this.onAgents(env, m.states, m.health);
		} else {
			const r = env.agents.find((x) => x.agent.id === m.agent);
			if (r?.agent.kind !== "line") return;
			this.onSessions(r, r.agent.sessions(m.sessions));
		}
	}

	private onAgents(env: Env, states: Record<string, AgentState>, health: Record<string, AgentHealth> = {}): void {
		const harness = env.agents.filter((r) => health[r.agent.id]).map((r) => `${r.agent.id}=${health[r.agent.id]}`).join(", ");
		const summary = env.agents.map((r) => `${r.agent.id}=${states[r.agent.id] ?? "?"}`).join(", ") + (harness ? ` (health ${harness})` : "");
		if (summary !== env.agentsNote) {
			this.d.log(`${envKey(env)}: agents ${summary}`);
			env.agentsNote = summary;
		}
		for (const r of env.agents) {
			if (health[r.agent.id]) r.health = health[r.agent.id];
			const s = states[r.agent.id];
			if (!s) continue;
			r.state = s;
			if (r.agent.kind === "line" && s !== "up") r.online = false;
			if (r.agent.kind === "stream") {
				if (s === "up") this.openChannel(env, r);
				else this.closeChannel(r);
			}
		}
		this.update();
	}

	private onSessions(r: AgentRun, sessions: AgentSession[]): void {
		const counts: Record<string, number> = {};
		for (const s of sessions) counts[s.state] = (counts[s.state] ?? 0) + 1;
		this.d.log(`${r.key}: ${sessions.length} session(s) ${JSON.stringify(counts)}`);
		r.sessions = sessions;
		r.online = true;
		this.update();
	}

	private onWatcherExit(env: Env, w: Watcher, code: number | null): void {
		if (env.watcher !== w) return;
		env.watcher = undefined;
		env.watcherExitedAt = w.stopping ? null : this.d.now();
		env.agentsNote = undefined;
		this.d.log(`${envKey(env)}: watcher ended (${code}${w.stopping ? ", stopped" : ""})`);
		// Without its watcher an environment is offline as a whole: channels go too and reopen once it reports again.
		for (const r of env.agents) {
			r.state = undefined;
			r.health = undefined;
			if (r.agent.kind === "line") r.online = false;
			this.closeChannel(r);
		}
		// Unexpected end (exec dropped, or we replaced a silent one): restart right after the backoff instead of
		// waiting for the next round, so its keys show offline as briefly as possible.
		if (!w.stopping && this.ready) setTimeout(() => void this.tick(), RESTART_BACKOFF_MS + 200).unref?.();
		this.update();
	}

	/** Opens a stream agent's channel if its watcher reports it up and none is open (after a backoff if one ended). */
	private openChannel(env: Env, r: AgentRun): void {
		const agent = r.agent;
		if (agent.kind !== "stream" || !this.current(env) || !env.watcher || r.state !== "up" || r.channel || !this.wantsAgent(env, agent.id)) return;
		const now = this.d.now();
		if (r.channelExitedAt !== null && now - r.channelExitedAt < channelBackoffMs(r)) return;
		this.d.log(`${r.key}: opening channel`);
		r.channelLastLineAt = now;
		r.channelExitedAt = null;
		r.channelStopping = false;
		r.channelReported = false;
		const ch: Channel = agent.open(env.host, env.info.name, { retainMs: () => this.settings.timeoutMinutes * 60_000 }, {
			snapshot: (sessions) => {
				if (r.channel !== ch) return;
				r.channelLastLineAt = this.d.now();
				r.channelReported = true;
				r.channelFailures = 0;
				this.onSessions(r, sessions);
			},
			heartbeat: () => {
				if (r.channel !== ch) return;
				r.channelLastLineAt = this.d.now();
			},
			log: (msg) => this.d.log(`${r.key}: ${msg}`),
			exit: (code) => this.onChannelExit(env, r, ch, code),
		});
		r.channel = ch;
	}

	private closeChannel(r: AgentRun): void {
		if (!r.channel) return;
		r.channelStopping = true;
		r.channel.stop();
	}

	private onChannelExit(env: Env, r: AgentRun, ch: Channel, code: number | null): void {
		if (r.channel !== ch) return;
		r.channel = undefined;
		r.online = false;
		const stopping = !!r.channelStopping;
		r.channelStopping = false;
		r.channelExitedAt = stopping ? null : this.d.now();
		if (!stopping) r.channelFailures = r.channelReported ? 1 : r.channelFailures + 1;
		const retry = r.channelFailures > 1 ? `; ${r.channelFailures} in a row without sessions, next try in ${channelBackoffMs(r) / 1000} s` : "";
		this.d.log(`${r.key}: channel ended (${code}${stopping ? ", closed" : ""})${stopping ? "" : retry}`);
		if (stopping) {
			this.openChannel(env, r); // up again while it was closing
		} else if (env.watcher) {
			// Ended on its own (e.g. its daemon went away): unknown until the watcher has checked again.
			r.state = undefined;
			env.watcher.proc.stdin.write(`probe ${r.agent.id}\n`);
			if (this.ready) setTimeout(() => void this.tick(), channelBackoffMs(r) + 200).unref?.();
		}
		this.update();
	}

	// ── keys ───────────────────────────────────────────────────────────

	private update(): void {
		if (!this.ready) return;
		const now = this.d.now();
		const online = new Set<string>();
		const sessions: Session[] = [];
		for (const env of this.envs.values()) {
			for (const r of env.agents) {
				if (!r.online) continue;
				online.add(r.key);
				for (const s of r.sessions) sessions.push({ ...s, host: env.host.id, env: env.info.name, agent: r.agent.id });
			}
		}
		const ordered = orderSlots([...this.keys.values()]);
		const { slots } = assign({ prev: this.slots, sessions, online, slotCount: ordered.length, now, timeoutMs: this.settings.timeoutMinutes * 60_000 });
		const changed = JSON.stringify(slots) !== JSON.stringify(this.slots);
		this.slots = slots;
		for (const wk of Object.keys(this.windows)) if (!isOverviewWindow(wk) && !(wk in slots)) delete this.windows[wk];
		const bySlot = new Map(Object.values(slots).filter((e) => e.slot !== null).map((e) => [e.slot as number, e]));
		ordered.forEach((k, i) => {
			const e = bySlot.get(i);
			const view: KeyView = e ? { state: e.state, label: this.label(e.host, e.env), name: e.name } : { state: "empty" };
			const img = renderKey(view);
			if (this.drawn.get(k.context) !== img) {
				this.drawn.set(k.context, img);
				this.d.setImage(k.context, img);
			}
		});
		for (const [context, s] of this.overviews) {
			const agent = this.agentById.get(s.agent);
			const view: OverviewView = isComplete(s) && agent ? this.overviewView(s, agent) : {};
			const img = renderOverview(view);
			if (this.drawn.get(context) !== img) {
				this.drawn.set(context, img);
				this.d.setImage(context, img);
			}
		}
		this.syncWindows();
		if (changed) this.save();
	}

	/** An overview key's look: where, its icon (the key's own, else the agent's), the agent's health as its watcher last
	 *  reported it (offline while that isn't current: host off, environment not running, no watcher), and the number
	 *  of sessions if asked for and the agent is online. */
	private overviewView(s: OverviewSettings, agent: AgentAdapter): OverviewView {
		const env = this.isEnabled(s.host) ? this.envs.get(`${s.host}/${s.env}`) : undefined;
		const r = env?.info.status === "running" && env.watcher ? env.agents.find((a) => a.agent.id === s.agent) : undefined;
		const health: AgentHealth = r?.health ?? "offline";
		return {
			label: this.label(s.host, s.env),
			agent: agent.name,
			icon: s.icon || this.d.agentIcon?.(agent.id),
			health,
			count: s.count && health === "online" && r?.online ? r.sessions.length : undefined,
			note: this.stopping.has(targetKey(s)) ? "stopping…" : undefined,
		};
	}

	private save(): void {
		this.d.persist({ slots: this.slots, windows: this.windows, settings: this.settings });
	}
}
