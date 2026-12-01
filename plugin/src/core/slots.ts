// Sticky slot assignment. The sort decides where a NEW session lands; a shown session never moves.
import { originKey, isLive, type KeyPos, type KeyState, type Origin, type Session } from "./types.ts";

/** Per tracked session; persisted in the plugin's global settings. */
export interface SlotEntry extends Origin {
	/** Key index, or null once its key was released by the timeout (kept so it doesn't come straight back). */
	slot: number | null;
	id: string;
	name: string;
	state: KeyState;
	/** Epoch ms when it last entered a non-live state; null while working/blocked. */
	inactiveSince: number | null;
	/** The session's start (epoch ms), if known: orders a recall among sessions that went inactive together. */
	startedAt?: number;
}

/** sessionId → entry. A plain object so it serializes as-is. */
export type SlotMap = Record<string, SlotEntry>;

export interface AssignInput {
	prev: SlotMap;
	/** Current sessions of every ONLINE origin (latest snapshot each). */
	sessions: Session[];
	/** `originKey`s of the origins that are online. Entries of the others show offline and keep their key. */
	online: ReadonlySet<string>;
	slotCount: number;
	now: number;
	/** Timeout X (ms): a non-live session frees its key after this long. */
	timeoutMs: number;
}

export interface AssignResult {
	slots: SlotMap;
	/** Live sessions that want a key but found none (for an overflow indicator). */
	waiting: Session[];
}

/** Exchanges the sessions on two keys (user gesture). An empty key takes the other's session. */
export function swapSlots(slots: SlotMap, a: number, b: number): SlotMap {
	if (a === b) return slots;
	const out: SlotMap = {};
	for (const [sid, e] of Object.entries(slots)) {
		out[sid] = e.slot === a ? { ...e, slot: b } : e.slot === b ? { ...e, slot: a } : e;
	}
	return out;
}

/** Keys ordered row by row, then by column. Index in the result = slot number. */
export function orderSlots(keys: readonly KeyPos[]): KeyPos[] {
	return [...keys].sort((a, b) => a.row - b.row || a.column - b.column);
}

const byPlacement = (a: Session, b: Session): number =>
	a.host.localeCompare(b.host) || a.env.localeCompare(b.env) || a.startedAt - b.startedAt || a.sessionId.localeCompare(b.sessionId);

const origin = (o: Origin): Origin => ({ host: o.host, env: o.env, agent: o.agent });

export function assign({ prev, sessions, online, slotCount, now, timeoutMs }: AssignInput): AssignResult {
	const bySid = new Map(sessions.map((s) => [s.sessionId, s]));
	const slots: SlotMap = {};
	const used = new Set<number>();
	const candidates: Session[] = []; // want a key: new sessions, and released ones that came back to life

	// 1. Update every known entry.
	for (const [sid, e] of Object.entries(prev)) {
		const s = bySid.get(sid);
		const originOnline = online.has(originKey(e));
		if (originOnline && !s) continue; // gone from the list (e.g. `claude rm`): forget at once
		const state: KeyState = originOnline && s ? s.state : "offline";
		const inactiveSince = isLive(state) ? null : isLive(e.state) || e.inactiveSince === null ? now : e.inactiveSince;
		let slot = e.slot !== null && e.slot < slotCount ? e.slot : null;
		if (slot !== null && inactiveSince !== null && now - inactiveSince >= timeoutMs) slot = null; // timed out
		if (slot === null && s && isLive(state)) {
			candidates.push(s); // released earlier, live again: competes for a free key below
			continue;
		}
		if (slot === null && !s) {
			// Released, and its origin is offline (e.g. right after a plugin start, before anything
			// reported). Keep the entry unchanged, or the session would come back as "new" with a fresh X.
			slots[sid] = { ...e, slot: null, state, inactiveSince };
			continue;
		}
		slots[sid] = { slot, ...origin(e), id: s?.id ?? e.id, name: s?.name ?? e.name, state, inactiveSince, startedAt: s?.startedAt ?? e.startedAt };
		if (slot !== null) used.add(slot);
	}

	// 2. New sessions. One that is already done/failed/stopped at first sight gets no key (user decision):
	//    its finish time is unknown, so X can't be applied. It is tracked without a key and gets one only
	//    if it becomes working/blocked again.
	for (const s of sessions) {
		if (s.sessionId in prev) continue;
		if (isLive(s.state)) candidates.push(s);
		else slots[s.sessionId] = { slot: null, ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: now, startedAt: s.startedAt };
	}

	// 3. Fill free keys in sort order. Spec (Overflow): when keys are scarce, a waiting blocked session
	//    takes the next free key first. Winners land in sort order.
	const free: number[] = [];
	for (let i = 0; i < slotCount; i++) if (!used.has(i)) free.push(i);
	let winners = candidates;
	if (candidates.length > free.length) {
		const rank = (s: Session) => (s.state === "blocked" ? 0 : 1);
		winners = [...candidates].sort((a, b) => rank(a) - rank(b) || byPlacement(a, b)).slice(0, free.length);
	}
	const winnerSet = new Set(winners);
	[...winners].sort(byPlacement).forEach((s, i) => {
		slots[s.sessionId] = { slot: free[i], ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: isLive(s.state) ? null : now, startedAt: s.startedAt };
	});
	// Losers are still tracked (slot null) so a non-live one doesn't grab a key on a later snapshot.
	const waiting: Session[] = [];
	for (const s of candidates) {
		if (winnerSet.has(s)) continue;
		slots[s.sessionId] = { slot: null, ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: isLive(s.state) ? null : now, startedAt: s.startedAt };
		if (isLive(s.state)) waiting.push(s);
	}
	return { slots, waiting };
}

// ── the Sessions key (experiment: docs/experiments/sessions-key.md) ──

/** Free keys: indexes below slotCount that no entry holds. */
function freeSlots(slots: SlotMap, slotCount: number): number[] {
	const used = new Set(Object.values(slots).map((e) => e.slot));
	const free: number[] = [];
	for (let i = 0; i < slotCount; i++) if (!used.has(i)) free.push(i);
	return free;
}

const hidden = (slots: SlotMap) => Object.entries(slots).filter(([, e]) => e.slot === null);

/** Recall order: blocked, working, then the rest newest first (went inactive last, then started last). */
const recallRank = (e: SlotEntry) => (e.state === "blocked" ? 0 : e.state === "working" ? 1 : 2);
const byRecall = ([, a]: [string, SlotEntry], [, b]: [string, SlotEntry]) =>
	recallRank(a) - recallRank(b) || (b.inactiveSince ?? 0) - (a.inactiveSince ?? 0) || (b.startedAt ?? 0) - (a.startedAt ?? 0);

/** Puts hidden sessions (tracked, no key) on the free keys, in recall order. A recalled session that isn't live
 *  starts X again now. Free keys are filled lowest index first; nothing changes without free keys. */
export function recall(slots: SlotMap, slotCount: number, now: number): { slots: SlotMap; placed: number } {
	const free = freeSlots(slots, slotCount);
	const picks = hidden(slots).sort(byRecall).slice(0, free.length);
	if (!picks.length) return { slots, placed: 0 };
	const next: SlotMap = { ...slots };
	picks.forEach(([sid, e], i) => {
		next[sid] = { ...e, slot: free[i], inactiveSince: isLive(e.state) ? null : now };
	});
	return { slots: next, placed: picks.length };
}

export interface Overview {
	total: number;
	blocked: number;
	working: number;
	/** done, failed or stopped */
	finished: number;
	offline: number;
	/** Tracked without a key. */
	hidden: number;
	/** What a recall would place now: min(hidden, free keys). */
	place: number;
	/** A blocked session has no key. */
	alert: boolean;
}

export function overview(slots: SlotMap, slotCount: number): Overview {
	const all = Object.values(slots);
	const count = (f: (e: SlotEntry) => boolean) => all.filter(f).length;
	const hid = hidden(slots);
	return {
		total: all.length,
		blocked: count((e) => e.state === "blocked"),
		working: count((e) => e.state === "working"),
		finished: count((e) => e.state === "done" || e.state === "failed" || e.state === "stopped"),
		offline: count((e) => e.state === "offline"),
		hidden: hid.length,
		place: Math.min(hid.length, freeSlots(slots, slotCount).length),
		alert: hid.some(([, e]) => e.state === "blocked"),
	};
}
