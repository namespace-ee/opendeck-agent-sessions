#!/bin/bash
# Claude's part of the environment watcher (env.sh). A line agent: its sessions are
# `claude agents --json --all`, background ones only, read when a file it is built from changes (a Node
# notifier, inotify through fs.watch). Without Node, or if the notifier dies, read every REFRESH s.
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
CLAUDE_SAFETY="${DECK_SAFETY:-1800}" # with a notifier: read this often anyway, in case it missed something
claude_bin="" claude_notifier="" claude_read_at=0

# The notifier writes `nudge claude` to fd 3 (the environment watcher's FIFO) when one of these changes.
# Files `claude agents` is built from (Claude Code 2.1.33x):
#   daemon/roster.json       background workers known to the daemon (a kill or a claim rewrites it)
#   jobs/<id>/               one per background session; deleted when the session is removed (ctrl+x)
#   jobs/<id>/state.json     working / blocked / done ...
#   sessions/<pid>.json      one per running session: name, busy / idle, kind
# They are replaced by atomic rename. A change nudges only if the file differs once the fields that
# churn while a session works are left out; anything unparseable counts as a change.
read -r -d '' NOTIFY <<'JS'
const fs = require("fs"), path = require("path");
const root = process.argv[1], coalesceMs = Number(process.argv[2]) || 50;
const debug = process.env.DECK_NOTIFY_DEBUG ? (m) => process.stderr.write(`notify: ${m}\n`) : () => {};
const IGNORE = new Set(["updatedAt", "statusUpdatedAt", "tokens", "fan", "inFlight", "linkScanOffset", "linkScanPath", "tempo"]);
const seen = new Map(); // file -> fingerprint (null: absent)
let timer = null;

function nudge(why) {
	debug(why);
	if (timer) return;
	timer = setTimeout(() => {
		timer = null;
		try { fs.writeSync(3, "nudge claude\n"); } catch {} // fd 3 is held open read-write: can't fail; the ppid check ends us
	}, coalesceMs);
}
function fingerprint(file) {
	let txt;
	try { txt = fs.readFileSync(file, "utf8"); } catch (e) { return e.code === "ENOENT" ? null : `?${Date.now()}`; }
	try { return JSON.stringify(JSON.parse(txt), (k, v) => (IGNORE.has(k) ? undefined : v)); } catch { return `?${Date.now()}`; }
}
/** Re-reads one file; nudges if it matters and changed. quiet: initial scan. */
function check(file, quiet) {
	const fp = fingerprint(file), old = seen.get(file);
	if (fp === null) seen.delete(file); else seen.set(file, fp);
	if (!quiet && fp !== old && !(fp === null && old === undefined)) nudge(path.relative(root, file));
}

const watchers = new Map(); // dir -> fs.FSWatcher
function watch(dir, onEvent) {
	if (watchers.has(dir)) return true;
	try {
		const w = fs.watch(dir, { persistent: true }, (_ev, name) => onEvent(name ? String(name) : null));
		w.on("error", () => { w.close(); watchers.delete(dir); }); // dir deleted
		watchers.set(dir, w);
		return true;
	} catch (e) {
		if (e.code === "ENOENT" || e.code === "ENOTDIR") return false;
		throw e; // e.g. ENOSPC (inotify watch limit): die, the watcher falls back to refreshes
	}
}
const isJson = (n) => n.endsWith(".json") && !n.startsWith(".") && !n.includes(".tmp");

function watchJob(id, quiet) {
	const dir = path.join(root, "jobs", id);
	if (!watch(dir, (n) => { if (n === null || n === "state.json") check(path.join(dir, "state.json"), false); })) return;
	check(path.join(dir, "state.json"), quiet);
}
function onJobs(n, quiet) {
	if (n === null) return scanJobs(false);
	if (n.startsWith(".") || n.endsWith(".json")) return; // drafts, pins.json
	const dir = path.join(root, "jobs", n);
	if (fs.existsSync(dir)) return watchJob(n, quiet);
	watchers.get(dir)?.close(); watchers.delete(dir);
	check(path.join(dir, "state.json"), quiet); // removed: nudges if we knew its state
}
function scanJobs(quiet) {
	let names = [];
	try { names = fs.readdirSync(path.join(root, "jobs")); } catch {}
	for (const n of names) onJobs(n, quiet);
	for (const f of [...seen.keys()]) if (f.startsWith(path.join(root, "jobs") + path.sep) && !fs.existsSync(path.dirname(f))) check(f, quiet);
}
function onDir(sub, n, quiet) {
	const dir = path.join(root, sub);
	if (n !== null) { if (isJson(n) && (sub === "sessions" || n === "roster.json")) check(path.join(dir, n), quiet); return; }
	let names = [];
	try { names = fs.readdirSync(dir); } catch {}
	for (const m of names) onDir(sub, m, quiet);
	for (const f of [...seen.keys()]) if (path.dirname(f) === dir && !names.includes(path.basename(f))) check(f, quiet);
}

/** Arms watchers on whatever exists; the parents' watchers re-arm when root or a subdir appears. */
function arm(quiet) {
	if (!watch(root, (n) => { if (n === null || ["jobs", "sessions", "daemon"].includes(n)) arm(false); })) {
		watch(path.dirname(root), (n) => { if (n === null || n === path.basename(root)) arm(false); });
		return;
	}
	if (watch(path.join(root, "jobs"), (n) => onJobs(n, false))) scanJobs(quiet);
	for (const sub of ["sessions", "daemon"]) if (watch(path.join(root, sub), (n) => onDir(sub, n, false))) onDir(sub, null, quiet);
}

arm(true);
debug(`watching ${watchers.size} dirs under ${root}`);
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 5000); // watcher gone
JS

claude_probe() {
	if command -v claude >/dev/null 2>&1 || [ -x "$HOME/.local/bin/claude" ]; then PROBE=up; else PROBE=absent; fi
}

claude_start() {
	claude_bin=$(command -v claude || echo "$HOME/.local/bin/claude")
	if [ -z "${DECK_NO_NOTIFY:-}" ] && command -v node >/dev/null; then
		if [ -n "${DECK_NOTIFY_DEBUG:-}" ]; then node -e "$NOTIFY" "$CLAUDE_DIR" 50 </dev/null >/dev/null &
		else node -e "$NOTIFY" "$CLAUDE_DIR" 50 </dev/null >/dev/null 2>&1 &
		fi
		claude_notifier=$!
	fi
}

claude_stop() { [ -n "$claude_notifier" ] && kill "$claude_notifier" 2>/dev/null; claude_notifier=""; }

claude_tick() {
	local age=$((SECONDS - claude_read_at)) notifying=0 cur
	[ -n "$claude_notifier" ] && kill -0 "$claude_notifier" 2>/dev/null && notifying=1
	if [ "$1" = 1 ] || { [ $notifying = 0 ] && [ $age -ge "$REFRESH" ]; } || [ $age -ge "$CLAUDE_SAFETY" ]; then
		claude_read_at=$SECONDS
		cur=$("$claude_bin" agents --json --all </dev/null 2>/dev/null |
			jq -c 'map(select(.kind=="background") | {id, sessionId, name, startedAt, state, status, cwd}) | sort_by(.startedAt)') || return
		[ -n "$cur" ] && snap claude "$cur"
	fi
}
