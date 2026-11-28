# Host-side research: sbx CLI + KWin/Konsole (2026-11-26)

Tags: **CONFIRMED** means a primary source (docs, upstream source code, or a maintainer-visible issue with logs) says so. **LIKELY** means inferred. **UNKNOWN** means it needs a host test, and the command to run is given.
sbx docs are generated from `docker/docs` `data/sbx_cli/*.yaml`. I read the raw YAML because the HTML pages render client-side. KDE sources were read on the GitHub mirrors (KDE/kwin, KDE/konsole, master, Nov 2026). invent.kde.org is blocked by this sandbox's network policy.

## 1. `sbx ls`
- **CONFIRMED** flags: `--format table|json|yaml`, `--json`, `-q/--quiet` (names only). The docs' own example is `sbx ls --format json`. Description: "List all sandboxes with their agent, status, published ports, and workspace." [S1]
- **CONFIRMED** the output is a top-level JSON array; the docs show `sbx ls --json | jq -r '.[].name'`. `--json` is an alias for `--format json` [R8, §7].
- **CONFIRMED** (release notes): the JSON also contains host bind mounts / workspace fields, and `sbx ls` reports unreadable sandbox state instead of omitting it [S8]. **LIKELY** per-item fields `name`, `id`, `agent`, `status`, `workspace`, with `status` values `"running"` / `"stopped"`. This comes from the sbx-herdr plugin by a Docker docs maintainer, which decodes sandboxd's `GET /sandbox` with exactly these fields and tests `Status != "running"` [S10]. The table view shows decorations such as `running (detached)` and `running (not responding)` [S3][S11]. The JSON may or may not carry the detached flag separately.
  - UNKNOWN exact schema. Run: `sbx ls --format json | jq .` with at least one running, one stopped, and one detached sandbox. Also run `sbx inspect NAME --json | jq .`.
- **CONFIRMED**: `sbx ls` is a client of the host daemon `sandboxd` over a unix socket. If the daemon is down, `sbx ls` auto-starts the daemon ("Starting sandboxd daemon...") [S12]. It does not start sandboxes. **LIKELY**: ls does a per-running-VM health probe. In the macOS issue a frozen VM made `/runtime` calls take 15 s each, and `sbx ls` hung [S11].
- **CONFIRMED** gotcha: the CLI has no client-side timeout. A wedged daemon makes every `sbx` call hang forever [S12][S13]. **Wrap every call in `timeout 5 sbx ls --format json`.**
- Cost every ~10 s: **LIKELY** cheap. Each call is one Go CLI process plus a local HTTP GET. The plugin sbx-herdr talks to the socket directly instead: `sbx daemon status --json` gives `.socket`, then `GET http://localhost/sandbox` (5 s timeout), with `/daemon/health` giving `api_version` [S10]. That API is undocumented and private.
  - Warning: `sbx tui` polling every 5 s with `POST /start` and `exec` caused two daemon wedges or crashes, #385 and #496 [S13][S14]. Plain `ls`/`GET` was not the trigger. Don't poll with `exec`.
  - UNKNOWN cost. Run `time (for i in $(seq 20); do sbx ls --format json >/dev/null; done)` and check that the daemon log stays quiet.

## 2. `sbx exec`
- **CONFIRMED** flags: `-i/--interactive`, `-t/--tty`, `-e/--env`, `--env-file`, `-u/--user`, `-w/--workdir`. Foreground only: no `-d`, and `--detach-keys` is rejected. The exit status is the command's own. sbx itself exits 125 if it can't run the command (for example, no such sandbox), and 127 for a missing command [S2][S3][S8].
- **CONFIRMED** idle auto-stop exists for local sandboxes. The daemon stops a sandbox **30 s after its last session disconnects**. Daemon log: `session disconnected, deferring auto-stop ... delay 30s` [S15][S16]. Docs: "stops automatically when no sessions keep it running" [S3].
  - Exception: **detached** sandboxes (`sbx run -d`) never auto-stop. The mode persists across `sbx stop`, and only `sbx rm` clears it [S3][S16].
- **CONFIRMED** (#699 log): an exec is a session, so a long-running `sbx exec` keeps the sandbox up [S16]. Local sandboxes have no TTL; TTL is cloud-only [S9].
- Concurrent execs: **LIKELY** fine, to one sandbox or several. The TUI and herdr run many in parallel, and "active sessions" is plural in `sbx inspect` [S4][S13]. No documented limit.
  - UNKNOWN. Run `for i in 1 2 3; do sbx exec NAME sleep 600 & done; sbx inspect NAME`.
- Latency: the first exec into a running-but-idle sandbox can take ~5–6 s. Later ones are near-instant (#352, Linux/KVM) [S17].
- Suspend/resume: **UNKNOWN**, no doc. **LIKELY** the microVM (a KVM process under sandboxd) and the processes inside it are frozen and resume together with the host. The exec stream is a local unix socket (CLI to daemon) plus a host-to-VM channel, so it should survive. In-guest TCP connections, such as Claude's API streams, may reset.
  - Counter-evidence: on macOS, after an overnight sleep, sessions were killed because of an auth/keychain failure (#138) [S18]. On Windows, a VM died while idle and `ls` still showed running (#908) [S11].
  - Test: start `sbx exec -it NAME bash -c 'while :; do date; sleep 5; done'` in Konsole, then `systemctl suspend`, wait 2 min, resume. Check that the stream continues, that `sbx ls` is consistent, and that `sbx exec NAME uptime` works. Also check `journalctl --user -u '*sbx*'` or `~/.local/state/.../sandboxd/daemon.log`, wherever `sbx diagnose` says the logs are.

## 3. exec against a STOPPED sandbox
- **CONFIRMED: it starts it.** "If the sandbox is stopped, it is started first." [S2]. The sandbox then stays up for the session plus 30 s, or forever if it is in detached mode [S16]. `port publish` also starts a stopped sandbox [S3].
- No `--no-start` flag exists [S2]. **A watcher must never `exec` unless `ls` just said `running`.** The race between ls, auto-stop, and exec can still wake it. Keep the watcher's exec as the *session* (one long-lived exec), not periodic probes.
- Reporting: STATUS column is `running` / `stopped`, plus decorations `(detached)` and `(not responding)` [S3][S11]. Known bug: a dead VM can still show `running (detached)` (#908) [S11].

## 4. KWin `Window.pid` and Konsole `--separate`
- **CONFIRMED**: `Q_PROPERTY(int pid READ pid CONSTANT)`, "The pid of the process owning this window", since 5.20 [S5]. On Wayland it comes from the client socket credentials.
- **CONFIRMED** in Konsole master `main.cpp` [S6]: `--separate` or `--nofork` makes `shouldUseNewProcess()` return true, which selects `KDBusService::Multiple`. That means no hand-off to an existing instance and no fork or re-exec, so the pid the launcher gets from spawning `konsole` **is** the window's pid. `--nofork` is kept as an alias. The default `UseSingleInstance` is false anyway [S7]. Each instance also registers D-Bus name `org.kde.konsole-<PID>`, which is handy for talking to that window.
- **LIKELY** risks where the pid differs: a wrapper launcher (flatpak Konsole, `flatpak-spawn --host`, `systemd-run`, KIO/`kstart`, or a shell-script `konsole`). Spawn `/usr/bin/konsole` directly.
- UNKNOWN on the user's version. Run `konsole --separate -e sleep 300 & echo $!` and compare it with the `pid` in `kdotool search --class konsole getwindowpid %@`.

## 5. KWin activation from a D-Bus-loaded script
- **CONFIRMED** Plasma 6 names: `workspace.activeWindow` (read/write), `workspace.windowList()`, `workspace.stackingOrder`. Plasma 5 used `activeClient` and `clientList()` [S4][S19].
- **CONFIRMED** (source): the setter calls `Workspace::activateWindow(w)`. That un-minimises the window, switches desktop or activity, `raiseWindow()`, and `requestFocus()` [S4][S20]. It has **no focus-stealing-prevention check**; FSP applies to client activation requests such as xdg-activation. A KDE dev confirmed that the `activeWindow` property works [S21].
  - LIKELY OK over another app. Recent reports mention fullscreen-raise regressions in 6.7.x [S21].
  - UNKNOWN, test with `kdotool search --class konsole windowactivate` while another app is focused.
- D-Bus API (`org.kde.KWin`, iface `org.kde.kwin.Scripting`, path `/Scripting`): `loadScript(path, pluginName) -> int id`, which returns -1 if the name is already loaded; `isScriptLoaded(name)`; `unloadScript(name)`; `start()`, which runs all loaded scripts. Each script gets `/Scripting/Script<id>`, iface `org.kde.kwin.Script`, with `run()` (delayed reply after the file loads asynchronously) and `stop()` [S20].
  - Gotcha: `id = scripts.size()`, so ids are reused after unloads. Always unload.
- One-shot best practice, as kdotool does it [S22]:
  1. Write a temp file.
  2. Use a unique plugin name (for example the temp-file name).
  3. Call `loadScript`, then `Script<id>.run`.
  4. Have the script report back with `callDBus(<caller unique name>, ...)` and wait for a marker, with a 5 s timeout.
  5. Call `unloadScript(name)`, always, including on error.
  - `print()` output goes to the journal.
- Alternative: **kdotool** v0.3.0 (Sep 2026, Plasma 6 only) provides `search --pid N`, `windowactivate`, `getwindowpid`, and `kwinscript --inline` [S22]. xdg-activation needs a token from the focused app, so it is not usable from a daemon. Use the KWin script.

## 6. Titles
- **CONFIRMED** (Konsole source): the window caption is the tab title, and the default format is `LocalTabTitleFormat="%d : %n"` (cwd : foreground program). So it reads `… : sbx` and is generic [S23].
  - Titles set by OSC 0/2 escapes from inside the sandbox are stored as `userTitle`. They are shown only if the format contains `%w` or the `ShowWindowTitleOnTitleBar` setting is on (default false) [S23].
  - **LIKELY** OSC bytes from Claude Code pass through `sbx exec -t`, since it is a raw PTY stream.
- Recommendation: identify windows by **pid**, not title. To get a stable label anyway, launch `konsole --separate -p tabtitle="sbx: NAME" -e sbx exec -it NAME …`. The `tabtitle` profile key exists, and the format has no `%w`, so in-sandbox titles can't override it [S23].
  - UNKNOWN that `-p tabtitle=` still applies on the user's Konsole build. Run `konsole --separate -p tabtitle=TEST -e sleep 60` and check the titlebar.

## Sources
- S1 https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx_ls.yaml (= https://docs.docker.com/reference/cli/sbx/ls/)
- S2 https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx_exec.yaml (= https://docs.docker.com/reference/cli/sbx/exec/)
- S3 https://docs.docker.com/ai/sandboxes/usage/ (raw: https://docs.docker.com/ai/sandboxes/usage.md)
- S4 https://github.com/KDE/kwin/blob/master/src/scripting/workspace_wrapper.h and workspace_wrapper.cpp; sbx inspect: https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx_inspect.yaml
- S5 https://github.com/KDE/kwin/blob/master/src/window.h (Window::pid)
- S6 https://github.com/KDE/konsole/blob/master/src/main.cpp (shouldUseNewProcess)
- S7 https://github.com/KDE/konsole/blob/master/src/settings/konsole.kcfg
- S8 https://raw.githubusercontent.com/docker/docs/main/content/manuals/ai/sandboxes/release-notes.md
- S9 https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx_ttl.yaml
- S10 https://github.com/dvdksn/sbx-herdr/blob/HEAD/internal/sandbox/client.go
- S11 https://github.com/docker/sbx-releases/issues/908 ; https://github.com/docker/sbx-releases/issues/163
- S12 https://github.com/docker/sbx-releases/issues/398
- S13 https://github.com/docker/sbx-releases/issues/385
- S14 https://github.com/docker/sbx-releases/issues/496
- S15 https://github.com/docker/sbx-releases/issues/450
- S16 https://github.com/docker/sbx-releases/issues/699
- S17 https://github.com/docker/sbx-releases/issues/352
- S18 https://github.com/docker/sbx-releases/issues/138
- S19 https://develop.kde.org/docs/plasma/kwin/api/ (403 to fetch from here; names verified in source); https://invent.kde.org/documentation/develop-kde-org/-/issues/157
- S20 https://github.com/KDE/kwin/blob/master/src/activation.cpp ; https://github.com/KDE/kwin/blob/master/src/scripting/scripting.cpp ; scripting.h ; org.kde.kwin.Script.xml
- S21 https://bugs.kde.org/show_bug.cgi?id=487703 ; https://discuss.kde.org/t/fullscreen-windows-are-not-raised-correctly-after-kwin-6-7-5-update/50074
- S22 https://github.com/jinliu/kdotool (README, src/main.rs, src/templates.rs)
- S23 https://github.com/KDE/konsole/blob/master/src/profile/Profile.cpp ; src/session/Session.cpp ; src/session/SessionController.cpp ; src/MainWindow.cpp

## 7. Remote sbx (sandboxes on another machine over SSH)
Same tag scheme. Sources R1–R14 are listed at the end of this section.

**7.1 Built-in remote mode? No. Plan on `ssh host sbx …`.**
- **CONFIRMED** global flags are only `--cloud`, `--debug`, `--no-input`, `--version`. No `--host`, contexts, or `ssh://` endpoint [R1]. `--cloud` means Docker's hosted Cloud Sandboxes API (`connect.docker.com`), not your own remote box [R1][R2].
- **CONFIRMED** the daemon listens only on a local unix socket (named pipe on Windows) [R3]. Clients check that the socket belongs to the same account [R4]. The daemon accepts SSH-proxy connections "only while you have an active Docker login" [R3].
- An env var `DOCKER_SANDBOXES_API` exists. The docs call it a "daemon endpoint location" override (ignored when running as root) but don't document its format [R5][R4]. In principle one could `ssh -L /tmp/r.sock:<remote socket>` and point the local CLI at it.
  - **LIKELY** not worth it: undocumented, the client and daemon versions must match, and the local CLI reads settings, secrets, and feature flags from the *local* host.
  - UNKNOWN. Run on the remote: `sbx daemon status --json`, which gives `.socket`. Then on the laptop: `ssh -NL /tmp/rsbx.sock:<socket> host &` and `DOCKER_SANDBOXES_API=unix:///tmp/rsbx.sock sbx ls --json`. Also try the bare path.
- **LIKELY** usable for JSON polling: forward the socket and call the private REST API directly, as sbx-herdr does with `GET /sandbox` and `/daemon/health` [S10]. That avoids per-call CLI startup on the remote. It is undocumented, so version-check `api_version`.
- Built-in SSH integration: `sbx setup ssh` adds a `Match "*.sbx"` block with `ProxyCommand "sbx" ssh proxy '%n'`. SSH ends at the daemon, there is no sshd in the VM, and connecting to a stopped sandbox starts it [R3]. That is for reaching a sandbox *on the same host*.
  - **LIKELY** it could be chained from the laptop with your own block, e.g. `Host *.rsbx` + `ProxyCommand ssh host sbx ssh proxy %n` + `KnownHostsCommand ssh host sbx ssh known-hosts %H`. This isn't documented; plain `ssh -t host sbx exec -it …` is simpler.

**7.2 Platforms and headless operation**
- **CONFIRMED** supported hosts [R6]:
  - macOS 14+
  - Windows 11 with Windows Hypervisor Platform
  - Ubuntu 24.04+, where local sandboxes need KVM and the user in the `kvm` group. Ubuntu derivatives are not tested or supported. Other distros work via release artifacts but are "not supported".
  - Docker Desktop and Engine are **not** required [R6].
- **CONFIRMED** headless Linux is supported (FAQ: "Can I use Docker Sandboxes on headless Linux? Yes"). Without a Secret Service, secrets go to a permission-protected file [R7].
- Cloud VMs need nested virtualization. Example: a GCE VM with nested virtualization enabled (#258) [R10].
- **CONFIRMED** unattended login: `echo "$DOCKER_PAT" | sbx login --username <id> --password-stdin`, with a PAT of at least Read scope [R8]. A login is needed per host, and the daemon refuses SSH proxying without one [R3].
- Also on a headless box:
  - Use `--no-input` and `--force` in scripts. A confirmation without a TTY exits 1 [R8].
  - Watch out for login expiry and keyring problems. Login and keyring issues killed sessions after a sleep in #138 [S18], and #663 is a gnome-keyring crash [R14].
- **CONFIRMED** perf gotcha on keychain-less Linux: every CLI call, even `sbx version`, used to burn about 3 s of CPU on scrypt decryption, scaling with the number of stored secrets (#429, #456). The work factor was lowered in v0.39, but only secrets stored after that get the faster setting [R9].
  - **Measure the remote poll cost.** Run `time ssh host sbx ls --json` ten times in a row.
  - Prefer one long-lived `ssh` connection (ControlMaster, or a single `ssh host 'while sleep 10; do timeout 5 sbx ls --json; done'` stream) over a fresh `ssh` per poll.
  - `sbx events --json` (NDJSON) exists per the automation docs [R8]. It is undocumented otherwise; UNKNOWN, check `ssh host sbx events --help`. It might replace polling entirely.
- **UNKNOWN** whether sandboxd, which is auto-spawned by the first `sbx` call with no supervisor [S14], survives SSH logout. It may not if systemd-logind has `KillUserProcesses=yes`, or with no linger.
  - Test: `ssh host 'sbx ls >/dev/null; pgrep -af sandboxd'`, log out, then `ssh host pgrep -af sandboxd`.
  - Mitigation: `loginctl enable-linger $USER` and keep a tmux or systemd-user unit running `sbx daemon start`. That is LIKELY, not documented.

**7.3 TTY through `ssh -t host sbx exec -it …`**
- **LIKELY works.** sbx just needs a local TTY, which `ssh -t` provides. The docs' own interactive pattern is a normal terminal running `sbx exec -it` [R11].
- **CONFIRMED** history: `sbx exec -it` once didn't pass the initial size or SIGWINCH, so `stty size` showed `0 0`. It was fixed in a dev build in April 2026 and closed (#63) [R11]. `sbx run` kit sessions still miss resizes on macOS (#830) [R11]. ssh forwards window-change requests, so the chain should work.
  - Test: `ssh -t host sbx exec -it NAME bash -c 'stty size; trap "stty size" WINCH; sleep 60'`, then resize the Konsole window.
- TERM: `sbx run claude` rewrites e.g. `xterm-kitty` to `xterm-256color`. `sbx exec` passes env through and is the workaround (#277) [R12]. Konsole's `xterm-256color` is fine.
- Known stream glitches in `sbx run`: ANSI sequences split across chunks, and in-band query replies (OSC 11) dropped. Direct ssh to `name.sbx` did not have these problems (#751) [R13]. **LIKELY** the same relay is used for exec; watch for TUI glitches in Claude Code.
- `sbx exec -i` (no `-t`) over `ssh -T`: sbx relays bytes and does no line buffering (LIKELY). Buffering is then decided by the *inner* program: with no TTY, libc/Python fully buffer stdout, while Node/Claude Code write through.
  - Force line output inside with `stdbuf -oL` or `python -u`, or use `sbx exec -t` without `-i`.
  - Test: `ssh -T host sbx exec -i NAME sh -c 'for i in 1 2 3; do echo $i; sleep 2; done'`, and check the lines arrive 2 s apart.
- Every exec logs a harmless `error sending stdin EOF via CloseWrite` warning (#505) [R13].

**7.4 Auto-stop on a remote**
- **CONFIRMED** it is the same daemon logic on all OSes. Auto-stop runs 30 s after the last session disconnects; the #450 log is from Windows and #699 is from Linux [S15][S16].
- **CONFIRMED** there is no setting to change or disable the delay. None appears in the settings reference [R5].
- The only switch is detached mode: `sbx run -d --name NAME` keeps the sandbox running forever. It is permanent until `sbx rm` (#699 asks for a way to undo it) [S3][S16].
- Implication: an `ssh host sbx exec …` that dies when the laptop sleeps or the network drops ends the session, and 30 s later the sandbox stops. The Claude session inside dies with it, unless the sandbox is detached or Claude runs in tmux/nohup inside the VM. A tmux inside a non-detached sandbox still dies when the VM stops.
  - **For remote background sessions, use detached sandboxes, or run the agent via `sbx run -d`.**
- Related: `egress.stalledConnectionTimeoutSeconds` (default 30 s) closes outbound TCP from the sandbox, such as Claude API streams, after a stall like a network change. Raise it on hosts with flaky links; it needs a daemon restart [R5]. This also applies to laptop suspend (§2).

**7.5 Docs/issues about remote use**
- The official SSH integration is for editors and desktop apps (VS Code, Cursor, Claude Desktop, …) on the same host [R3].
- The CI/headless page covers PAT login, `--json` parsing (it shows `sbx ls --json | jq -r '.[].name'`, so the output is a **top-level array**), and exit codes [R8].
- #430 asks for a "remote" workflow, meaning git-remote clones, not remote hosts [R10]. #653 is a user running their own sshd in a sandbox over Tailscale. That sshd session misses the sandbox env that `sbx exec` provides [R12].
- No official "sbx on a remote dev box via SSH" guide exists. Remote use is "install sbx on the box, `sbx login` there, then drive it with `ssh host sbx …`".

### Sources (section 7)
- R1 https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx.yaml (global options); sbx_ls.yaml/sbx_exec.yaml (inherited options)
- R2 https://docs.docker.com/ai/sandboxes/cloud/ (raw: content/manuals/ai/sandboxes/cloud/_index.md); https://docs.docker.com/reference/api/sandboxes/latest/operations/listSandboxes.md
- R3 https://docs.docker.com/ai/sandboxes/integrations/ (raw: content/manuals/ai/sandboxes/integrations/_index.md, "How SSH connections work"); https://raw.githubusercontent.com/docker/docs/main/data/sbx_cli/sbx_setup_ssh.yaml
- R4 https://raw.githubusercontent.com/docker/docs/main/content/manuals/ai/sandboxes/release-notes.md (root paths/DOCKER_SANDBOXES_API; "Unix clients verify that daemon sockets belong to the same account")
- R5 https://docs.docker.com/ai/sandboxes/configuration/settings/ (raw: configuration/settings.md; env-var behaviour, egress.stalledConnectionTimeoutSeconds, no auto-stop key); https://raw.githubusercontent.com/docker/docs/main/content/manuals/ai/sandboxes/faq.md (root-user section)
- R6 https://docs.docker.com/ai/sandboxes/install/ (raw: install.md)
- R7 https://docs.docker.com/ai/sandboxes/faq/ ("Can I use Docker Sandboxes on headless Linux?")
- R8 https://docs.docker.com/ai/sandboxes/usage/workflows/automation/ (raw: workflows/automation.md)
- R9 https://github.com/docker/sbx-releases/issues/429 ; https://github.com/docker/sbx-releases/issues/456
- R10 https://github.com/docker/sbx-releases/issues/258 ; https://github.com/docker/sbx-releases/issues/430
- R11 https://github.com/docker/sbx-releases/issues/63 ; https://github.com/docker/sbx-releases/issues/830
- R12 https://github.com/docker/sbx-releases/issues/277 ; https://github.com/docker/sbx-releases/issues/653
- R13 https://github.com/docker/sbx-releases/issues/751 ; https://github.com/docker/sbx-releases/issues/505
- R14 https://github.com/docker/sbx-releases/issues/663

## 8. `sbx events --json` as a replacement for polling `sbx ls` (2026-11-28, measured on sbx v0.50.0, Linux)
Context: gnome-keyring-daemon aborts on this machine every 5–12 h (6 core dumps 26–28 Nov, `status=6/ABRT`). Two of the six are preceded in the user journal by the #663 signature: `aes_negotiate: assertion 'session' failed`, then `gkd_secret_service_get_pkcs11_session: assertion 'client' failed` [R14]. The other four log nothing in the 2 min before the abort. sandboxd keeps no lasting D-Bus connection, which fits #663 (reported fixed in v0.51.0). Secret Service traffic was not monitored, by choice. The deck now uses this stream instead of `sbx ls` every 30 s and `sbx inspect`.

**8.1 What it emits** (all **CONFIRMED** by test)
- `sbx events [TYPE...] [--json]`: NDJSON on stdout, one object per line. stderr gets one human line, `○ listening for all events (Ctrl-C to stop)`. `TYPE` filters by dot-boundary prefix (`sandbox.lifecycle` selects `sandbox.lifecycle.*`).
- Types seen: `sandbox.lifecycle`, `sandbox.ports`, `policy.network` (every allowed or blocked egress host with counts, so it is noisy), `sync`. **Always filter to `sandbox.lifecycle`**.
- `sandbox.lifecycle` actions: `created`, `started`, `stopped`, `deleted`. Fields: `action`, `sandbox_name`, `sandbox_id`, `created_at`, `timestamp`, `id` (event UUID), and `seq` on live events only.
- **Snapshot on subscribe**: the stream starts with one `started`/`stopped` line per existing sandbox, then `{"type":"sync","action":"complete"}`. The `sync` marker is sent even when filtered to `sandbox.lifecycle`. Snapshot lines have no `seq`. So the snapshot *is* the initial `sbx ls`: no separate list is needed at start or reconnect.
- `seq` counts every event type in the daemon's lifetime (gaps are the filtered-out types) and restarts at 1 after a daemon restart.
- Sequences seen:
  - `sbx create` → `created` then `started` about 2 s later (create starts the sandbox).
  - `sbx rm --force` on a running sandbox → `stopped` then `deleted`.
  - `sbx stop` → `stopped`.
  - An exec against a stopped sandbox → `started`.
  - The idle auto-stop 30 s after the last exec → `stopped` (`deck-test`: exec ended 15:51:03.8, `stopped` 15:51:33.9).
  - An exec into an already running sandbox emits **nothing**: there is no exec or session event, and `last_used_at` is not in any event.

**8.2 Daemon restart**
- **CONFIRMED** `sbx daemon restart` ends the stream: `sbx events` **exits 0**, with nothing on stderr. Events during the restart are lost. So every exit, clean or not, means "disconnected": resubscribe, and the new snapshot covers the gap. A daemon restart also stops running sandboxes, and an exec sent meanwhile (e.g. restarting a watcher on the stale "running") waits for the new daemon and boots the sandbox again (seen 2026-11-28): until the new snapshot, treat every sandbox as not running.
- **LIKELY** the same applies to a daemon crash or `sbx daemon stop`.
- sbx's own TUI follows the same stream: its binary logs `[Sandbox] event seq gap; reconnecting to re-snapshot` and `[Dashboard] event stream closed; relying on poll`.

**8.3 Not tested**
- **UNKNOWN** suspend/resume. Client and daemon sleep together on one unix socket, so **LIKELY** the stream survives; a daemon restart after resume ends it, which is handled like any other end.
- **UNKNOWN** a daemon that is wedged but alive [§1, S12]: the stream has no heartbeat, so it would just go quiet. The watchers' own heartbeats (each an `sbx exec`) would still show such a sandbox offline.
- **UNKNOWN** keyring reads per stream and per `sbx ls`.
