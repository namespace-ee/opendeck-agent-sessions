// Sticky slot assignment. The sort decides where a NEW session lands; a shown session never moves.
import { originKey, isLive, type KeyPos, type KeyState, type Origin, type Session } from "./types.ts";

/** Per tracked session; persisted in the plugin's global settings. */
export interface SlotEntry extends Origin {
	/** Key index, or null once its key was released (timeout X, or taken off by the user; kept so it doesn't come
	 *  straight back). */
	slot: number | null;
	id: string;
	name: string;
	state: KeyState;
	/** Epoch ms when it last entered a non-live state; null while working/blocked. */
	inactiveSince: number | null;
	/** Taken off its key by the user while live (being stopped): gets none while still reported live; dropped once it
	 *  is reported not live (its stop took) or its origin goes offline. */
	dismissed?: true;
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

/** Takes a session off its key (user gesture). It stays tracked, so it doesn't come back as new. A live one (being
 *  stopped) is kept off until reported not live (`dismissed`); any other is simply released: live again, it competes
 *  for a key. */
export function dismissSlot(slots: SlotMap, sid: string): SlotMap {
	const e = slots[sid];
	if (!e || e.slot === null) return slots;
	return { ...slots, [sid]: { ...e, slot: null, ...(isLive(e.state) && { dismissed: true as const }) } };
}

/** Undoes `dismissed` (its stop failed or did nothing): a live session competes for a free key again. */
export function undismissSlot(slots: SlotMap, sid: string): SlotMap {
	const e = slots[sid];
	if (!e?.dismissed) return slots;
	const { dismissed: _, ...rest } = e;
	return { ...slots, [sid]: rest };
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
		// A dismissal holds only while its session is still reported live: reported not live, its stop took; offline,
		// it is no longer followed, so whatever it reports next (e.g. running again) counts as new news.
		const dismissed = e.dismissed && s && isLive(state) ? { dismissed: true as const } : {};
		if (slot === null && s && isLive(state) && !dismissed.dismissed) {
			candidates.push(s); // released earlier, live again: competes for a free key below
			continue;
		}
		if (slot === null && !s) {
			// Released, and its origin is offline (e.g. right after a plugin start, before anything
			// reported). Keep the entry unchanged, or the session would come back as "new" with a fresh X.
			const { dismissed: _, ...kept } = e;
			slots[sid] = { ...kept, slot: null, state, inactiveSince };
			continue;
		}
		slots[sid] = { slot, ...origin(e), id: s?.id ?? e.id, name: s?.name ?? e.name, state, inactiveSince, ...dismissed };
		if (slot !== null) used.add(slot);
	}

	// 2. New sessions. One that is already done/failed/stopped at first sight gets no key (user decision):
	//    its finish time is unknown, so X can't be applied. It is tracked without a key and gets one only
	//    if it becomes working/blocked again.
	for (const s of sessions) {
		if (s.sessionId in prev) continue;
		if (isLive(s.state)) candidates.push(s);
		else slots[s.sessionId] = { slot: null, ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: now };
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
		slots[s.sessionId] = { slot: free[i], ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: isLive(s.state) ? null : now };
	});
	// Losers are still tracked (slot null) so a non-live one doesn't grab a key on a later snapshot.
	const waiting: Session[] = [];
	for (const s of candidates) {
		if (winnerSet.has(s)) continue;
		slots[s.sessionId] = { slot: null, ...origin(s), id: s.id, name: s.name, state: s.state, inactiveSince: isLive(s.state) ? null : now };
		if (isLive(s.state)) waiting.push(s);
	}
	return { slots, waiting };
}
