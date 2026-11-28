// Claude's notifier (see claude.sh): `node claude-notify.cjs <claude dir> <coalesce ms>`, with fd 3 open on the
// environment watcher's FIFO. Writes `nudge claude` there when a file `claude agents` is built from changes.
// .cjs: always CommonJS, whatever package.json a parent directory has.
const fs = require("fs"), path = require("path");
const root = process.argv[2], coalesceMs = Number(process.argv[3]) || 50;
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
