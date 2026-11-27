// Glue between OpenDeck events, the pure core and the adapters. Talks to hosts, agents and the UI only
// through their interfaces: nothing here knows sbx, Claude, Codex, Konsole or KWin.
import { assign, orderSlots, swapSlots, type SlotMap } from "./core/slots.ts";
import { decide, newLife, type Clients, type EnvInfo, type EnvLife } from "./core/lifetime.ts";
import { feedKey, isLive, type AgentSession, type KeyPos, type Session } from "./core/types.ts";
import { renderKey, type KeyView } from "./render.ts";
import type { HostAdapter } from "./hosts/host.ts";
import type { AgentAdapter, Feed } from "./agents/agent.ts";
import type { UiAdapter, WindowRef } from "./ui/ui.ts";

export interface Settings {
	/** Spec: X, e.g. 30 min. A non-live session frees its key after X; an environment whose feeds are all that
	 *  holds it lets go of them after X without a live session (core/lifetime.ts). */
	timeoutMinutes: number;
	/** Spec: every 30 s. How often hosts list their environments. */
	lsIntervalSeconds: number;
	/** Not in spec (default, to confirm): hold at least this long for a long press. */
	longPressMs: number;
}
export const DEFAULT_SETTINGS: Settings = { timeoutMinutes: 30, lsIntervalSeconds: 30, longPressMs: 600 };

/** Allowed range per setting (the settings panel uses the same limits). */
export const SETTING_LIMITS: Record<keyof Settings, [number, number]> = {
	timeoutMinutes: [1, 1440],
	lsIntervalSeconds: [10, 600],
	longPressMs: [200, 3000],
};

/** Keeps known keys with an integer value inside its range; returns the clean part and what was rejected. */
export function validateSettings(input: unknown): { ok: Partial<Settings>; rejected: string[] } {
	const ok: Partial<Settings> = {};
	const rejected: string[] = [];
	if (!input || typeof input !== "object") return { ok, rejected };
	for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
		const lim = SETTING_LIMITS[k as keyof Settings];
		if (!lim) continue;
		if (typeof v === "number" && Number.isInteger(v) && v >= lim[0] && v <= lim[1]) ok[k as keyof Settings] = v;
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
	/** Each environment gets a feed for every one of these it has installed. */
	agents: AgentAdapter[];
	ui: UiAdapter;
}

/** One agent in one environment. Whether it should run is decided per environment (core/lifetime.ts). */
interface FeedState {
	key: string;
	agent: AgentAdapter;
	feed?: Feed;
	/** We asked it to stop for idleness. */
	stopping?: boolean;
	/** When it ended on its own (exec dropped, hung): restart only after a backoff. */
	exitedAt: number | null;
	setupDone?: boolean;
	setupRunning?: boolean;
	sessions: AgentSession[];
	online: boolean;
	lastLineAt: number;
}

interface Env {
	host: HostAdapter;
	info: EnvInfo;
	/** Agents found installed; undefined until detected (again: after each restart of the environment). */
	detected?: string[];
	/** Feeds of the detected agents (kept for one that went missing while its feed still runs). */
	feeds: FeedState[];
	life: EnvLife;
	/** Last lifetime note logged, so a reason that holds for many rounds is logged once. */
	note?: string;
}

/** A feed silent for two of its agent's heartbeat intervals and this much more is taken as hung. */
const HEARTBEAT_SLACK_MS = 30_000;
const heartbeatGraceMs = (a: AgentAdapter): number => 2 * a.heartbeatMs + HEARTBEAT_SLACK_MS;
const RESTART_BACKOFF_MS = 5_000;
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

	constructor(d: Deps) {
		this.d = d;
		this.hostById = new Map(d.hosts.map((h) => [h.id, h]));
		this.agentById = new Map(d.agents.map((a) => [a.id, a]));
	}

	/** Called once global settings arrive (or with {} if there are none). */
	load(p: Persisted): void {
		this.slots = p.slots ?? {};
		this.windows = p.windows ?? {};
		this.settings = { ...DEFAULT_SETTINGS, ...validateSettings(p.settings).ok };
		this.ready = true;
		this.d.log(
			`started: ${this.keys.size} key(s) placed, ${Object.keys(this.slots).length} remembered session(s); ` +
				`hosts ${this.d.hosts.map((h) => h.id).join(", ")}, agents ${this.d.agents.map((a) => a.id).join(", ")}, ui ${this.d.ui.id}; ` +
				`X=${this.settings.timeoutMinutes} min, list every ${this.settings.lsIntervalSeconds} s, long press ${this.settings.longPressMs} ms`,
		);
		this.update(); // draw the keys at once (empty or remembered sessions shown offline): don't wait for the hosts
		void this.tick();
		this.timer = setInterval(() => void this.tick(), this.settings.lsIntervalSeconds * 1000);
		this.timer.unref?.();
	}

	getSettings(): Settings {
		return { ...this.settings };
	}

	/** From the settings panel. Applies at once (timeouts, list interval, long press) and saves. */
	updateSettings(input: unknown): { settings: Settings; error?: string } {
		const { ok, rejected } = validateSettings(input);
		const before = this.settings.lsIntervalSeconds;
		this.settings = { ...this.settings, ...ok };
		if (Object.keys(ok).length) this.d.log(`settings: ${JSON.stringify(ok)}`);
		if (this.ready && this.settings.lsIntervalSeconds !== before) {
			if (this.timer) clearInterval(this.timer);
			this.timer = setInterval(() => void this.tick(), this.settings.lsIntervalSeconds * 1000);
			this.timer.unref?.();
		}
		this.update(); // a shorter X frees keys now
		this.save();
		return { settings: this.getSettings(), error: rejected.length ? rejected.join("; ") : undefined };
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		for (const env of this.envs.values()) for (const f of env.feeds) f.feed?.stop();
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
			this.d.log(`${feedKey(e)}: no adapter for this session`);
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

	// ── environments and feeds ─────────────────────────────────────────

	/** One round: list every host, then start/stop feeds. Rounds never overlap: a call during a round waits for it. */
	tick(): Promise<void> {
		this.inflight ??= this.round().finally(() => (this.inflight = undefined));
		return this.inflight;
	}

	private async round(): Promise<void> {
		await this.d.ui.refresh().catch((err) => this.d.log(`window refresh failed: ${String(err)}`));
		await Promise.all(this.d.hosts.map((h) => this.listHost(h)));
		await Promise.all([...this.envs.values()].filter((e) => e.info.status === "running" && !e.detected).map((e) => this.detect(e)));
		await Promise.all([...this.envs.values()].map((e) => this.lifetime(e)));
		this.update();
	}

	/** Starts or stops an environment's feeds as core/lifetime.ts decides; asks the host for its clients only when needed. */
	private async lifetime(env: Env): Promise<void> {
		if (!env.feeds.length) return;
		const now = this.d.now();
		for (const f of env.feeds) {
			if (f.feed && now - f.lastLineAt > heartbeatGraceMs(f.agent)) {
				this.d.log(`${f.key}: no heartbeat, restarting feed`);
				f.feed.stop(); // its exit handler marks it offline and starts the backoff
			}
		}
		const ours = env.feeds.filter((f) => f.feed).length;
		const cfg = { idleMs: this.settings.timeoutMinutes * 60_000, idleStop: env.host.policy.idleStop, sleepGraceMs: SLEEP_GRACE_MS };
		let d = decide(env.info, env.life, now, ours, undefined, cfg);
		if (d.action === "ask") {
			const clients: Clients = env.host.clients ? await env.host.clients(env.info.name).catch(() => null) : null;
			d = decide(env.info, env.life, this.d.now(), ours, clients, cfg);
		}
		env.life = d.life;
		if (d.note !== env.note) {
			if (d.note) this.d.log(`${env.host.id}/${env.info.name}: ${d.note}`);
			env.note = d.note;
		}
		for (const f of env.feeds) {
			if (d.action === "watch" && !f.feed && (f.exitedAt === null || now - f.exitedAt >= RESTART_BACKOFF_MS)) this.startFeed(env, f);
			else if (d.action === "idle" && f.feed) {
				f.stopping = true;
				f.feed.stop();
			}
		}
	}

	private async listHost(host: HostAdapter): Promise<void> {
		let list: EnvInfo[];
		try {
			list = await host.list();
		} catch (err) {
			this.d.log(String(err)); // keep the last good list
			return;
		}
		const summary = list.map((s) => `${s.name}=${s.status}`).join(", ") || "none";
		if (summary !== this.lastLsSummary.get(host.id)) {
			this.d.log(`${host.id}: ${summary}`);
			this.lastLsSummary.set(host.id, summary);
		}
		const seen = new Set<string>();
		for (const info of list) {
			const k = `${host.id}/${info.name}`;
			seen.add(k);
			const env: Env = this.envs.get(k) ?? { host, info, feeds: [], life: newLife(this.d.now()) };
			// Started again: what is installed may have changed.
			if (env.info.status !== "running" && info.status === "running") env.detected = undefined;
			env.info = info;
			this.envs.set(k, env);
		}
		for (const [k, env] of this.envs) {
			if (env.host === host && !seen.has(k) && env.feeds.every((f) => !f.feed)) this.envs.delete(k);
		}
	}

	/** Which agents are installed: one short command per environment, combining every agent's own test.
	 *  On failure the environment stays undetected and the next round tries again. */
	private async detect(env: Env): Promise<void> {
		const name = env.info.name;
		const script = this.d.agents.map((a) => `if ${a.detectCmd} >/dev/null 2>&1; then echo ${a.id}; fi`).join("\n");
		const r = await env.host.run(name, ["sh", "-c", script], 20);
		if (r.code !== 0) {
			this.d.log(`${env.host.id}/${name}: agent detection failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
			return;
		}
		const found = new Set(r.stdout.split("\n").map((s) => s.trim()));
		env.detected = this.d.agents.filter((a) => found.has(a.id)).map((a) => a.id);
		this.d.log(`${env.host.id}/${name}: agents ${env.detected.join(", ") || "none"}`);
		const now = this.d.now();
		const byAgent = new Map(env.feeds.map((f) => [f.agent.id, f]));
		env.feeds = this.d.agents
			.filter((a) => found.has(a.id) || byAgent.get(a.id)?.feed)
			.map(
				(agent) =>
					byAgent.get(agent.id) ?? {
						key: feedKey({ host: env.host.id, env: name, agent: agent.id }),
						agent,
						sessions: [],
						online: false,
						lastLineAt: now,
						exitedAt: null,
					},
			);
	}

	private startFeed(env: Env, f: FeedState): void {
		const name = env.info.name;
		// Setup only speeds updates up; the feed works without it. Run it alongside, not before.
		if (f.agent.setup && env.host.policy.agentSetup === "auto" && !f.setupDone && !f.setupRunning) {
			f.setupRunning = true;
			void f.agent
				.setup(env.host, name)
				.then((r) => {
					if (!r.ok) this.d.log(`${f.key}: setup failed: ${r.error ?? "?"} (feed still runs; refresh only)`);
					else this.d.log(`${f.key}: setup ${r.changed ? "done" : "already done"}`);
					f.setupDone = r.ok;
				})
				.finally(() => (f.setupRunning = false));
		}
		this.d.log(`${f.key}: starting feed`);
		f.lastLineAt = this.d.now();
		f.exitedAt = null;
		f.stopping = false;
		f.feed = f.agent.start(env.host, name, { retainMs: () => this.settings.timeoutMinutes * 60_000 }, {
			snapshot: (sessions) => this.onSnapshot(env, f, sessions),
			heartbeat: () => this.onHeartbeat(env, f),
			log: (msg) => this.d.log(`${f.key}: ${msg}`),
			exit: (code) => this.onFeedExit(f, code),
		});
	}

	private onSnapshot(env: Env, f: FeedState, sessions: AgentSession[]): void {
		const now = this.d.now();
		f.lastLineAt = now;
		const counts: Record<string, number> = {};
		for (const s of sessions) counts[s.state] = (counts[s.state] ?? 0) + 1;
		this.d.log(`${f.key}: ${sessions.length} session(s) ${JSON.stringify(counts)}`);
		f.sessions = sessions;
		f.online = true;
		this.noteLive(env, sessions, now);
		this.update();
	}

	/** Feeds report on change only, so a session that stays working longer than X sends no snapshot:
	 *  a heartbeat while the latest list has a live session counts as live too. */
	private onHeartbeat(env: Env, f: FeedState): void {
		const now = this.d.now();
		f.lastLineAt = now;
		this.noteLive(env, f.sessions, now);
	}

	/** A live session in any of the environment's feeds keeps all of them (and so the environment) up. */
	private noteLive(env: Env, sessions: AgentSession[], now: number): void {
		if (sessions.some((s) => isLive(s.state))) env.life = { ...env.life, lastLiveAt: now };
	}

	private onFeedExit(f: FeedState, code: number | null): void {
		f.feed = undefined;
		f.online = false;
		f.exitedAt = f.stopping ? null : this.d.now();
		this.d.log(`${f.key}: feed ended (${code}${f.stopping ? ", idle stop" : ""})`);
		// Unexpected end (exec dropped, or we replaced a silent one): restart right after the backoff instead
		// of waiting for the next round, so its keys show offline as briefly as possible.
		if (!f.stopping && this.ready) setTimeout(() => void this.tick(), RESTART_BACKOFF_MS + 200).unref?.();
		f.stopping = false;
		this.update();
	}

	// ── keys ───────────────────────────────────────────────────────────

	private update(): void {
		if (!this.ready) return;
		const now = this.d.now();
		const online = new Set<string>();
		const sessions: Session[] = [];
		for (const env of this.envs.values()) {
			for (const f of env.feeds) {
				if (!f.online) continue;
				online.add(f.key);
				for (const s of f.sessions) sessions.push({ ...s, host: env.host.id, env: env.info.name, agent: f.agent.id });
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
