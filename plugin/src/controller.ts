// Glue between OpenDeck events, the pure core and the adapters. Talks to hosts, agents and the UI only
// through their interfaces: nothing here knows sbx, Claude, Codex, Konsole or KWin. Per environment: one
// watcher (watcher/env.sh with every agent's fragment), plus a channel per stream agent while it is up.
import { assign, orderSlots, swapSlots, type SlotMap } from "./core/slots.ts";
import { decide, newLife, type Clients, type EnvInfo, type EnvLife } from "./core/lifetime.ts";
import { originKey, isLive, type AgentSession, type KeyPos, type Session } from "./core/types.ts";
import { renderKey, type KeyView } from "./render.ts";
import type { HostAdapter } from "./hosts/host.ts";
import type { AgentAdapter, Channel } from "./agents/agent.ts";
import { parseWatcherLine, type AgentState } from "./core/watcher.ts";
import type { Proc } from "./sys/proc.ts";
import { createInterface } from "node:readline";
import type { UiAdapter, WindowRef } from "./ui/ui.ts";

export interface Settings {
	/** Spec: X, e.g. 30 min. A non-live session frees its key after X; an environment whose watcher and channels are all that
	 *  holds it lets go of them after X without a live session (core/lifetime.ts). */
	timeoutMinutes: number;
	/** Spec: every 30 s. How often hosts list their environments. */
	lsIntervalSeconds: number;
	/** Not in spec (default, to confirm): hold at least this long for a long press. */
	longPressMs: number;
	/** Host id → on/off (settings panel). A host missing from it is on. */
	hosts: Record<string, boolean>;
}
export const DEFAULT_SETTINGS: Settings = { timeoutMinutes: 30, lsIntervalSeconds: 30, longPressMs: 600, hosts: {} };

type NumericSetting = Exclude<keyof Settings, "hosts">;

/** Allowed range per numeric setting (the settings panel uses the same limits). */
export const SETTING_LIMITS: Record<NumericSetting, [number, number]> = {
	timeoutMinutes: [1, 1440],
	lsIntervalSeconds: [10, 600],
	longPressMs: [200, 3000],
};

/** Keeps known numeric keys with an integer value inside its range, and booleans for known host ids (others are
 *  dropped); returns the clean part and what was rejected. */
export function validateSettings(input: unknown, hostIds: readonly string[]): { ok: Partial<Settings>; rejected: string[] } {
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
	showAlert(context: string): void;
	persist(p: Persisted): void;
	log(msg: string): void;
	hosts: HostAdapter[];
	agents: AgentAdapter[];
	/** The environment watcher prints a line at least this often (default 180 s). */
	watcherRefreshMs?: number;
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
	/** `sessions` are current: reported by the watcher (line agent) or the channel (stream agent). */
	online: boolean;
	channel?: Channel;
	/** We closed it (idle stop, agent down). */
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
	/** We stopped it for idleness. */
	stopping: boolean;
	lastLineAt: number;
}

/** One environment: one watcher, plus a channel per stream agent that is up. */
interface Env {
	host: HostAdapter;
	info: EnvInfo;
	life: EnvLife;
	watcher?: Watcher;
	/** When the watcher ended on its own (exec dropped, hung): restart only after a backoff. */
	watcherExitedAt: number | null;
	agents: AgentRun[];
	/** Last lifetime note and agent states logged, so what holds for many rounds is logged once. */
	note?: string;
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
/** sbx stops a sandbox 30 s after its last exec ends; one list round (30 s) and slack on top. */
const SLEEP_GRACE_MS = 90_000;

export class Controller {
	private keys = new Map<string, KeyPos>();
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
	private lastLsSummary = new Map<string, string>();
	private inflight: Promise<void> | undefined;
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
		this.settings = this.merge(DEFAULT_SETTINGS, validateSettings(p.settings, this.hostIds()).ok);
		this.slots = this.withoutDisabledHosts(p.slots ?? {}); // a disabled host's keys must never show, nor attach
		this.ready = true;
		this.d.log(
			`started: ${this.keys.size} key(s) placed, ${Object.keys(this.slots).length} remembered session(s); ` +
				`hosts ${this.d.hosts.map((h) => `${h.id}${this.isEnabled(h.id) ? "" : " (off)"}`).join(", ")}, agents ${this.d.agents.map((a) => a.id).join(", ")}, ui ${this.d.ui.id}; ` +
				`X=${this.settings.timeoutMinutes} min, list every ${this.settings.lsIntervalSeconds} s, long press ${this.settings.longPressMs} ms`,
		);
		this.update(); // draw the keys at once (empty or remembered sessions shown offline): don't wait for the hosts
		void this.tick();
		this.timer = setInterval(() => void this.tick(), this.settings.lsIntervalSeconds * 1000);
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

	/** From the settings panel. Applies at once (timeouts, list interval, long press, hosts) and saves. */
	updateSettings(input: unknown): { settings: Settings; error?: string } {
		const { ok, rejected } = validateSettings(input, this.hostIds());
		const before = this.settings.lsIntervalSeconds;
		const wasOn = new Map(this.hostIds().map((id) => [id, this.isEnabled(id)]));
		this.settings = this.merge(this.settings, ok);
		if (Object.keys(ok).length) this.d.log(`settings: ${JSON.stringify(ok)}`);
		let turnedOn = false;
		for (const h of this.d.hosts) {
			const on = this.isEnabled(h.id);
			if (on === wasOn.get(h.id)) continue;
			this.d.log(`${h.id}: turned ${on ? "on" : "off"}`);
			if (on) turnedOn = true;
			else this.disableHost(h);
		}
		// A round in progress may have started before the change: run a fresh one after it.
		if (this.ready && turnedOn) void this.tick().then(() => this.tick());
		if (this.ready && this.settings.lsIntervalSeconds !== before) {
			if (this.timer) clearInterval(this.timer);
			this.timer = setInterval(() => void this.tick(), this.settings.lsIntervalSeconds * 1000);
			this.timer.unref?.();
		}
		this.update(); // a shorter X frees keys now
		this.save();
		return { settings: this.getSettings(), error: rejected.length ? rejected.join("; ") : undefined };
	}

	/** Turned off in the panel: let go of its environments for good and free its sessions' keys at once. Attach
	 *  windows already open are the user's: they stay, only no longer followed. */
	private disableHost(host: HostAdapter): void {
		for (const [k, env] of this.envs) {
			if (env.host !== host) continue;
			this.stopEnv(env);
			this.envs.delete(k);
		}
		this.lastLsSummary.delete(host.id);
		this.slots = this.withoutDisabledHosts(this.slots);
	}

	/** Stops an environment's watcher and channels on purpose (idle stop, host turned off): no restart follows. */
	private stopEnv(env: Env): void {
		for (const r of env.agents) r.state = undefined; // nothing reopens while they all end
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
		for (const env of this.envs.values()) {
			env.watcher?.proc.stop();
			for (const r of env.agents) r.channel?.stop();
		}
	}

	// ── OpenDeck events ────────────────────────────────────────────────

	keyAppeared(context: string, row: number, column: number): void {
		this.keys.set(context, { context, row, column });
		this.drawn.delete(context);
		this.update();
		// A key dragged onto the deck kept the action icon although its image had been sent: OpenDeck can
		// still be setting the new key up when the first setImage arrives. Send it once more shortly after.
		setTimeout(() => {
			if (!this.keys.has(context)) return;
			this.drawn.delete(context);
			this.update();
		}, 500).unref?.();
	}

	keyDisappeared(context: string): void {
		this.keys.delete(context);
		this.drawn.delete(context);
		this.update();
	}

	// Presses. One key: short press on release, long press once held for longPressMs.
	// Two keys held together (the second going down before the first's long press fired): both single
	// actions are cancelled; if both are still held longPressMs after the second went down, the two keys
	// swap their sessions (user decision; an exception to "a shown session never moves"). Released
	// earlier, or a third key: nothing happens.
	keyDown(context: string): void {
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
		if (!hit) return;
		const [sid, e] = hit;
		if (e.state === "offline") return this.d.showAlert(context);
		if (this.opening.has(sid)) return;
		const ref = this.windows[sid];
		// Stopped: the agent's side of the session is gone (Claude: `claude daemon stop`; Codex: its daemon
		// went away). A window opened before that still runs its attach client, which neither exits nor
		// recovers, so focusing it would show a dead window. Replace it, as a long press would: a fresh attach
		// resumes the session.
		if (e.state === "stopped" && this.d.ui.isOpen(ref)) return this.longPress(context);
		if (this.d.ui.isOpen(ref)) {
			try {
				await this.d.ui.focus(ref);
			} catch (err) {
				this.d.log(`focus failed: ${String(err)}`);
				this.d.showAlert(context);
			}
			return;
		}
		await this.open(sid, context);
	}

	private async longPress(context: string): Promise<void> {
		const hit = this.sessionAt(context);
		if (!hit) return;
		const [sid, e] = hit;
		if (e.state === "offline") return this.d.showAlert(context);
		if (this.opening.has(sid)) return;
		const ref = this.windows[sid];
		if (this.d.ui.isOpen(ref)) this.d.ui.close(ref);
		this.windowShown.delete(sid);
		await this.open(sid, context);
	}

	/** Attach window = UI terminal running the host's interactive wrapper around the agent's attach command. */
	private async open(sid: string, context: string): Promise<void> {
		const e = this.slots[sid];
		if (!e) return;
		const host = this.hostById.get(e.host);
		const agent = this.agentById.get(e.agent);
		if (!host || !agent) {
			this.d.log(`${originKey(e)}: no adapter for this session`);
			return this.d.showAlert(context);
		}
		const title = this.d.ui.windowTitle(host.label(e.env), e.name, e.state);
		this.opening.add(sid);
		try {
			const ref = await this.d.ui.open(title, host.interactiveArgv(e.env, agent.attachArgv(e.id)));
			if (ref) {
				this.windows[sid] = ref;
				// Title is set at launch; a window opened on a blocked session needs no attention: you just opened it.
				this.windowShown.set(sid, { title, attention: e.state === "blocked" });
			} else delete this.windows[sid];
		} catch (err) {
			this.d.log(`open failed: ${String(err)}`);
			delete this.windows[sid];
			this.d.showAlert(context);
		} finally {
			this.opening.delete(sid);
		}
		this.save();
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

	/** One round: list every host, then start/stop watchers and channels. Rounds never overlap: a call during a round waits for it. */
	tick(): Promise<void> {
		this.inflight ??= this.round().finally(() => (this.inflight = undefined));
		return this.inflight;
	}

	private async round(): Promise<void> {
		await this.d.ui.refresh().catch((err) => this.d.log(`window refresh failed: ${String(err)}`));
		await Promise.all(this.d.hosts.filter((h) => this.isEnabled(h.id)).map((h) => this.listHost(h)));
		await Promise.all([...this.envs.values()].map((e) => this.lifetime(e)));
		this.update();
	}

	/** Starts or stops an environment's watcher and channels as core/lifetime.ts decides; asks the host for its clients only when needed. */
	private async lifetime(env: Env): Promise<void> {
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
		const ours = (env.watcher ? 1 : 0) + env.agents.filter((r) => r.channel).length;
		const cfg = { idleMs: this.settings.timeoutMinutes * 60_000, idleStop: env.host.policy.idleStop, sleepGraceMs: SLEEP_GRACE_MS };
		let d = decide(env.info, env.life, now, ours, undefined, cfg);
		if (d.action === "ask") {
			const clients: Clients = env.host.clients ? await env.host.clients(env.info.name).catch(() => null) : null;
			d = decide(env.info, env.life, this.d.now(), ours, clients, cfg);
		}
		env.life = d.life;
		if (d.note !== env.note) {
			if (d.note) this.d.log(`${envKey(env)}: ${d.note}`);
			env.note = d.note;
		}
		if (d.action === "watch") {
			if (!env.watcher && (env.watcherExitedAt === null || now - env.watcherExitedAt >= RESTART_BACKOFF_MS)) await this.startWatcher(env);
			for (const r of env.agents) this.openChannel(env, r);
		} else if (d.action === "idle") {
			this.stopEnv(env);
		}
	}

	private async listHost(host: HostAdapter): Promise<void> {
		let list: EnvInfo[];
		try {
			list = await host.list();
		} catch (err) {
			const msg = String(err);
			if (msg !== this.lastLsSummary.get(host.id)) this.d.log(msg); // keep the last good list
			this.lastLsSummary.set(host.id, msg);
			return;
		}
		if (!this.isEnabled(host.id)) return; // turned off while it listed
		const summary = list.map((s) => `${s.name}=${s.status}`).join(", ") || "none";
		if (summary !== this.lastLsSummary.get(host.id)) {
			this.d.log(`${host.id}: ${summary}`);
			this.lastLsSummary.set(host.id, summary);
		}
		const seen = new Set<string>();
		for (const info of list) {
			const k = `${host.id}/${info.name}`;
			seen.add(k);
			const env: Env = this.envs.get(k) ?? {
				host,
				info,
				life: newLife(this.d.now()),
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
		if (!this.current(env) || env.watcher) return; // host turned off while it waited
		const argv = ["env", `DECK_AGENTS=${this.d.agents.map((a) => a.id).join(" ")}`, `DECK_REFRESH=${this.watcherRefreshMs / 1000}`, "bash", `${dir}/env.sh`];
		this.d.log(`${envKey(env)}: starting watcher`);
		const w: Watcher = { proc: env.host.spawn(env.info.name, argv), stopping: false, lastLineAt: this.d.now() };
		env.watcher = w;
		env.watcherExitedAt = null;
		createInterface({ input: w.proc.stdout }).on("line", (line) => this.onWatcherLine(env, w, line));
		w.proc.onExit((code) => this.onWatcherExit(env, w, code));
	}

	private onWatcherLine(env: Env, w: Watcher, line: string): void {
		if (env.watcher !== w) return;
		const now = this.d.now();
		w.lastLineAt = now;
		const m = parseWatcherLine(line);
		if (!m) {
			if (line.trim()) this.d.log(`${envKey(env)}: watcher: ${line.slice(0, 200)}`);
			return;
		}
		if (m.t === "hb") {
			// Line agents report on change only, so a session that stays working past X sends no snapshot:
			// a heartbeat while the latest list has a live session counts as live too.
			for (const r of env.agents) if (r.agent.kind === "line" && r.online) this.noteLive(env, r.sessions, now);
		} else if (m.t === "agents") {
			this.onAgents(env, m.states);
		} else {
			const r = env.agents.find((x) => x.agent.id === m.agent);
			if (r?.agent.kind !== "line") return;
			this.onSessions(env, r, r.agent.sessions(m.sessions));
		}
	}

	private onAgents(env: Env, states: Record<string, AgentState>): void {
		const summary = env.agents.map((r) => `${r.agent.id}=${states[r.agent.id] ?? "?"}`).join(", ");
		if (summary !== env.agentsNote) {
			this.d.log(`${envKey(env)}: agents ${summary}`);
			env.agentsNote = summary;
		}
		for (const r of env.agents) {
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

	private onSessions(env: Env, r: AgentRun, sessions: AgentSession[]): void {
		const now = this.d.now();
		const counts: Record<string, number> = {};
		for (const s of sessions) counts[s.state] = (counts[s.state] ?? 0) + 1;
		this.d.log(`${r.key}: ${sessions.length} session(s) ${JSON.stringify(counts)}`);
		r.sessions = sessions;
		r.online = true;
		this.noteLive(env, sessions, now);
		this.update();
	}

	private onWatcherExit(env: Env, w: Watcher, code: number | null): void {
		if (env.watcher !== w) return;
		env.watcher = undefined;
		env.watcherExitedAt = w.stopping ? null : this.d.now();
		env.agentsNote = undefined;
		this.d.log(`${envKey(env)}: watcher ended (${code}${w.stopping ? ", idle stop" : ""})`);
		// Without its watcher an environment is offline as a whole: channels go too and reopen once it reports again.
		for (const r of env.agents) {
			r.state = undefined;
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
		if (agent.kind !== "stream" || !this.current(env) || !env.watcher || r.state !== "up" || r.channel) return;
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
				this.onSessions(env, r, sessions);
			},
			heartbeat: () => {
				if (r.channel !== ch) return;
				r.channelLastLineAt = this.d.now();
				this.noteLive(env, r.sessions, r.channelLastLineAt);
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

	/** A live session in any of the environment's agents keeps the environment watched. */
	private noteLive(env: Env, sessions: AgentSession[], now: number): void {
		if (sessions.some((s) => isLive(s.state))) env.life = { ...env.life, lastLiveAt: now };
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
		for (const sid of Object.keys(this.windows)) if (!(sid in slots)) delete this.windows[sid];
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
		this.syncWindows();
		if (changed) this.save();
	}

	private save(): void {
		this.d.persist({ slots: this.slots, windows: this.windows, settings: this.settings });
	}
}
