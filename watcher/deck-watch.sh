#!/bin/bash
# deck-watch: runs inside a sandbox, started by the plugin as
#   sbx exec -i <sandbox> bash -c "$(cat deck-watch.sh)"
# Prints one JSON line per change of the background-session list, and a heartbeat per refresh:
#   {"t":"snap","at":<ms>,"sessions":[{id,sessionId,name,startedAt,state,status}, ...]}
#   {"t":"hb","at":<ms>}
#
# When to read `claude agents` (~0.24 s CPU per read): a small Node notifier (inotify through fs.watch)
# watches the files that list is built from, and nudges the loop below only when one of them changed in
# a way that matters (see NOTIFY). No hooks, no polling. Without Node, or if the notifier dies, the
# watcher falls back to reading every REFRESH seconds.
set -u
REFRESH="${DECK_REFRESH:-180}"    # heartbeat interval; also the read interval when there is no notifier
SAFETY="${DECK_SAFETY:-1800}"     # with a notifier: unprompted read this often anyway, in case it missed something
DEBOUNCE="${DECK_DEBOUNCE:-0.1}"  # after a nudge: gather the rest of a burst (a claim writes 3 files) before reading
CLAUDE_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"

CLAUDE=$(command -v claude || echo "$HOME/.local/bin/claude")
[ -x "$CLAUDE" ] || { printf '{"t":"error","msg":"claude not found"}\n'; exit 127; }

# Nudge FIFO: private to this watcher. DECK_FIFO lets tests nudge it directly.
own_dir=""
if [ -n "${DECK_FIFO:-}" ]; then FIFO=$DECK_FIFO; else own_dir=$(mktemp -d); FIFO=$own_dir/nudge; fi
[ -p "$FIFO" ] || { rm -f "$FIFO"; mkfifo -m 600 "$FIFO"; }
exec 3<>"$FIFO" # held open read-write: writers never block while we live
# Earlier versions nudged through hooks at this fixed path. Remove it so leftover hooks find no FIFO and
# skip at once (with a FIFO nobody reads, each would wait out its 1 s timeout).
legacy=/tmp/deck-watch-$(id -u).fifo
[ "$FIFO" != "$legacy" ] && [ -p "$legacy" ] && rm -f "$legacy"

# The notifier. Started below with fd 3 (the FIFO) to write nudges to and the plugin's pipe as stdin.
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
		try { fs.writeSync(3, "\n"); } catch { process.exit(3); } // watcher gone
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
process.stdin.on("data", () => {}).on("end", () => process.exit(0)).on("error", () => process.exit(0)); // plugin gone
JS

# Exit when the plugin goes away: our stdin is the plugin's pipe through `sbx exec -i`, so it reaches
# EOF when the plugin exits or is killed. Without this an orphaned watcher would keep the sandbox
# awake forever.
main=$$
exec 4<&0 # a background job's stdin is /dev/null in a non-interactive shell; keep the real one on fd 4
{ cat <&4 >/dev/null; kill -TERM "$main" 2>/dev/null; } &
helper=$!
notifier=""
if [ -z "${DECK_NO_NOTIFY:-}" ] && command -v node >/dev/null; then
	node -e "$NOTIFY" "$CLAUDE_DIR" 50 <&4 >/dev/null & # the plugin's pipe too: exits on its own when it closes
	notifier=$!
fi
exec 4<&- # only the helper and the notifier need it
trap 'exit 0' TERM INT HUP
trap 'kill $helper $notifier 2>/dev/null; [ -n "$own_dir" ] && rm -rf "$own_dir"' EXIT

notifying() { [ -n "$notifier" ] && kill -0 "$notifier" 2>/dev/null; }

prev=""
last_out=$SECONDS  # when we last printed anything; the plugin needs a line at least every REFRESH
last_read=$SECONDS
emit() {
	local cur
	last_read=$SECONDS
	cur=$("$CLAUDE" agents --json --all </dev/null 2>/dev/null |
		jq -c 'map(select(.kind=="background") | {id, sessionId, name, startedAt, state, status}) | sort_by(.startedAt)') || return
	[ -n "$cur" ] || return
	if [ "$cur" != "$prev" ]; then
		printf '{"t":"snap","at":%s,"sessions":%s}\n' "$(date +%s%3N)" "$cur"
		prev=$cur
		last_out=$SECONDS
	fi
}
heartbeat() { printf '{"t":"hb","at":%s}\n' "$(date +%s%3N)"; last_out=$SECONDS; }
drain() { while read -r -t 0.01 -u 3 _; do :; done; }

emit
while :; do
	# Wait for a nudge, but never past the next heartbeat: if nothing changes we'd otherwise print
	# nothing and look hung to the plugin.
	wait=$((REFRESH - (SECONDS - last_out))); [ "$wait" -lt 1 ] && wait=1
	if read -r -t "$wait" -u 3 _; then
		sleep "$DEBOUNCE"; drain; emit
	elif ! notifying || [ $((SECONDS - last_read)) -ge "$SAFETY" ]; then
		emit
	fi
	[ $((SECONDS - last_out)) -ge "$REFRESH" ] && heartbeat
done
