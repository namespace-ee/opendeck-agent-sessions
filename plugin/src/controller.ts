// Glue between OpenDeck events, sandboxes/watchers, the pure core and the desktop.
import { assign, orderSlots, swapSlots, type SlotMap } from "./core/slots.ts";
import { decide, noteSnapshot, type SandboxInfo, type WatcherState } from "./core/lifetime.ts";
import { parseSbxLs, parseWatcherLine } from "./core/snapshot.ts";
import { isLive, type KeyPos, type Session } from "./core/types.ts";
import { renderKey, type KeyView } from "./render.ts";

export interface Settings {
	/** Spec: X, e.g. 30 min. A non-live session frees its key after X; a sandbox with no live session for X lets go of its watcher. */
	timeoutMinutes: number;
	/** Spec: every 30 s. */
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
	/** sessionId → Konsole PID */
	windows?: Record<string, number>;
	settings?: Partial<Settings>;
}

export interface Deps {
	now(): number;
	setImage(context: string, image: string): void;
	showAlert(context: string): void;
	persist(p: Persisted): void;
	log(msg: string): void;
	sbxLs(): Promise<string>;
	installHooks(sandbox: string): Promise<{ ok: boolean; changed?: boolean; error?: string }>;
	startWatcher(sandbox: string, onLine: (l: string) => void, onExit: (code: number | null) => void): { stop(): void };
	isWindow(pid: number | undefined): boolean;
	openAttach(sandbox: string, id: string, title: string): number | undefined;
	closeWindow(pid: number): void;
	focusWindow(pid: number): Promise<void>;
	/** Window title kept in sync with the session (spec addition, user decision). */
	setWindowTitle(pid: number, title: string): Promise<void>;
	/** Taskbar attention while the session is blocked, without changing focus (spec addition, user decision). */
	setAttention(pid: number, on: boolean): Promise<void>;
	windowTitle(sandbox: string, name: string, state: string): string;
}

interface Sandbox {
	info: SandboxInfo;
	watcher?: { stop(): void };
	state?: WatcherState;
	/** We asked it to stop for idleness. */
	stopping?: boolean;
	hooksInstalled?: boolean;
	hooksInstalling?: boolean;
	sessions: Session[];
	online: boolean;
	lastLineAt: number;
}

/** Spec: watcher refreshes every 120–300 s and prints a heartbeat each time; deck-watch.sh uses 180 s. */
const WATCHER_REFRESH_MS = 180_000;
const HEARTBEAT_GRACE_MS = 2 * WATCHER_REFRESH_MS + 30_000;
const RESTART_BACKOFF_MS = 5_000;

export class Controller {
	private keys = new Map<string, KeyPos>();
	private slots: SlotMap = {};
	private windows: Record<string, number> = {};
	/** What we last told each open window (in memory; after a restart the first update re-sends). */
	private windowShown = new Map<string, { title: string; attention: boolean }>();
	private settings: Settings = { ...DEFAULT_SETTINGS };
	private sandboxes = new Map<string, Sandbox>();
	private drawn = new Map<string, string>();
	private pressedAt = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> | undefined; long: boolean; chord: boolean }>();
	private chord: { timer: ReturnType<typeof setTimeout> | undefined; fired: boolean } | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private ready = false;
	private lastLsSummary = "";
	private inflight: Promise<void> | undefined;
	private readonly d: Deps;

	constructor(d: Deps) {
		this.d = d;
	}

	/** Called once global settings arrive (or with {} if there are none). */
	load(p: Persisted): void {
		this.slots = p.slots ?? {};
		this.windows = p.windows ?? {};
		this.settings = { ...DEFAULT_SETTINGS, ...validateSettings(p.settings).ok };
		this.ready = true;
		this.d.log(
			`started: ${this.keys.size} key(s) placed, ${Object.keys(this.slots).length} remembered session(s); ` +
				`X=${this.settings.timeoutMinutes} min, sbx ls every ${this.settings.lsIntervalSeconds} s, long press ${this.settings.longPressMs} ms`,
		);
		this.update(); // draw the keys at once (empty or remembered sessions shown offline) — don't wait for sbx
		void this.tick();
		this.timer = setInterval(() => void this.tick(), this.settings.lsIntervalSeconds * 1000);
		this.timer.unref?.();
	}

	getSettings(): Settings {
		return { ...this.settings };
	}

	/** From the settings panel. Applies at once (timeouts, sbx interval, long press) and saves. */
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
		for (const sb of this.sandboxes.values()) sb.watcher?.stop();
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
		const pid = this.windows[sid];
		if (this.d.isWindow(pid)) {
			try {
				await this.d.focusWindow(pid);
			} catch (err) {
				this.d.log(`focus failed: ${String(err)}`);
				this.d.showAlert(context);
			}
			return;
		}
		this.open(sid, e.sandbox, e.id);
	}

	private async longPress(context: string): Promise<void> {
		const hit = this.sessionAt(context);
		if (!hit) return;
		const [sid, e] = hit;
		if (e.state === "offline") return this.d.showAlert(context);
		const pid = this.windows[sid];
		if (this.d.isWindow(pid)) this.d.closeWindow(pid);
		this.windowShown.delete(sid);
		this.open(sid, e.sandbox, e.id);
	}

	private open(sid: string, sandbox: string, id: string): void {
		const e = this.slots[sid];
		const title = this.d.windowTitle(sandbox, e?.name ?? id, e?.state ?? "");
		const pid = this.d.openAttach(sandbox, id, title);
		if (pid) {
			this.windows[sid] = pid;
			// Title is set at launch; a window opened on a blocked session needs no attention: you just opened it.
			this.windowShown.set(sid, { title, attention: e?.state === "blocked" });
		} else delete this.windows[sid];
		this.save();
	}

	/** Brings open windows' titles and attention in line with their sessions. */
	private syncWindows(): void {
		for (const [sid, pid] of Object.entries(this.windows)) {
			const e = this.slots[sid];
			if (!e || !this.d.isWindow(pid)) {
				this.windowShown.delete(sid);
				continue;
			}
			const title = this.d.windowTitle(e.sandbox, e.name, e.state);
			const attention = e.state === "blocked";
			const shown = this.windowShown.get(sid);
			if (shown?.title !== title) {
				this.d.setWindowTitle(pid, title).catch((err) => this.d.log(`window title failed: ${String(err)}`));
			}
			if (shown ? shown.attention !== attention : attention) {
				this.d.setAttention(pid, attention).catch((err) => this.d.log(`window attention failed: ${String(err)}`));
			}
			this.windowShown.set(sid, { title, attention });
		}
	}

	// ── sandboxes and watchers ─────────────────────────────────────────

	/** One round: sbx ls, then start/stop watchers. Rounds never overlap: a call during a round waits for it. */
	tick(): Promise<void> {
		this.inflight ??= this.round().finally(() => (this.inflight = undefined));
		return this.inflight;
	}

	private async round(): Promise<void> {
		const now = this.d.now();
		let list: SandboxInfo[] | undefined;
		try {
			list = parseSbxLs(await this.d.sbxLs());
		} catch (err) {
			this.d.log(String(err)); // keep the last good list
		}
		if (list) {
			const summary = list.map((s) => `${s.name}=${s.status}`).join(", ") || "none";
			if (summary !== this.lastLsSummary) {
				this.d.log(`sandboxes: ${summary}`);
				this.lastLsSummary = summary;
			}
			const seen = new Set(list.map((s) => s.name));
			for (const info of list) {
				const sb = this.sandboxes.get(info.name) ?? { info, sessions: [], online: false, lastLineAt: now };
				sb.info = info;
				this.sandboxes.set(info.name, sb);
			}
			for (const [name, sb] of this.sandboxes) if (!seen.has(name) && !sb.watcher) this.sandboxes.delete(name);
		}
		for (const sb of this.sandboxes.values()) {
			if (sb.watcher && now - sb.lastLineAt > HEARTBEAT_GRACE_MS) {
				this.d.log(`${sb.info.name}: no heartbeat, restarting watcher`);
				sb.watcher.stop(); // exit handler marks it offline
				continue;
			}
			const action = decide(sb.info, sb.state, now, { idleMs: this.settings.timeoutMinutes * 60_000, restartBackoffMs: RESTART_BACKOFF_MS });
			if (action === "start") this.startWatcher(sb);
			else if (action === "stop" && sb.watcher) {
				sb.stopping = true;
				sb.watcher.stop();
			}
		}
		this.update();
	}

	private startWatcher(sb: Sandbox): void {
		const name = sb.info.name;
		// Hooks only speed updates up; the watcher works without them. Install alongside, not before.
		if (!sb.hooksInstalled && !sb.hooksInstalling) {
			sb.hooksInstalling = true;
			void this.d
				.installHooks(name)
				.then((r) => {
					if (!r.ok) this.d.log(`${name}: hook install failed: ${r.error ?? "?"} (watcher still runs; refresh only)`);
					else this.d.log(`${name}: hooks ${r.changed ? "installed" : "already installed"}`);
					sb.hooksInstalled = r.ok;
				})
				.finally(() => (sb.hooksInstalling = false));
		}
		this.d.log(`${name}: starting watcher`);
		const now = this.d.now();
		sb.state = { running: true, lastLiveAt: now, idleStoppedAt: null, exitedAt: null };
		sb.lastLineAt = now;
		sb.stopping = false;
		sb.watcher = this.d.startWatcher(
			name,
			(line) => this.onWatcherLine(sb, line),
			(code) => this.onWatcherExit(sb, code),
		);
	}

	private onWatcherLine(sb: Sandbox, line: string): void {
		const now = this.d.now();
		sb.lastLineAt = now;
		const msg = parseWatcherLine(sb.info.name, line);
		if (!msg) {
			if (line.trim()) this.d.log(`${sb.info.name}: watcher: ${line.slice(0, 200)}`); // e.g. {"t":"error",...}
			return;
		}
		if (msg.t !== "snap") return;
		const counts: Record<string, number> = {};
		for (const s of msg.sessions) counts[s.state] = (counts[s.state] ?? 0) + 1;
		this.d.log(`${sb.info.name}: ${msg.sessions.length} session(s) ${JSON.stringify(counts)}`);
		sb.sessions = msg.sessions;
		sb.online = true;
		if (sb.state) sb.state = noteSnapshot(sb.state, msg.sessions.some((s) => isLive(s.state)), now);
		this.update();
	}

	private onWatcherExit(sb: Sandbox, code: number | null): void {
		const now = this.d.now();
		sb.watcher = undefined;
		sb.online = false;
		sb.state = sb.state
			? { ...sb.state, running: false, idleStoppedAt: sb.stopping ? now : null, exitedAt: sb.stopping ? null : now }
			: undefined;
		this.d.log(`${sb.info.name}: watcher ended (${code}${sb.stopping ? ", idle stop" : ""})`);
		// Unexpected end (exec dropped, or we replaced a silent one): restart right after the backoff instead
		// of waiting for the next sbx round, so the sandbox shows offline as briefly as possible.
		if (!sb.stopping && this.ready) setTimeout(() => void this.tick(), RESTART_BACKOFF_MS + 200).unref?.();
		sb.stopping = false;
		this.update();
	}

	// ── keys ───────────────────────────────────────────────────────────

	private update(): void {
		if (!this.ready) return;
		const now = this.d.now();
		const online = new Set([...this.sandboxes.values()].filter((s) => s.online).map((s) => s.info.name));
		const sessions = [...this.sandboxes.values()].filter((s) => s.online).flatMap((s) => s.sessions);
		const ordered = orderSlots([...this.keys.values()]);
		const { slots } = assign({ prev: this.slots, sessions, online, slotCount: ordered.length, now, timeoutMs: this.settings.timeoutMinutes * 60_000 });
		const changed = JSON.stringify(slots) !== JSON.stringify(this.slots);
		this.slots = slots;
		for (const sid of Object.keys(this.windows)) if (!(sid in slots)) delete this.windows[sid];
		const bySlot = new Map(Object.values(slots).filter((e) => e.slot !== null).map((e) => [e.slot as number, e]));
		ordered.forEach((k, i) => {
			const e = bySlot.get(i);
			const view: KeyView = e ? { state: e.state, sandbox: e.sandbox, name: e.name } : { state: "empty" };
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
