# usage: python3 -I pty.py <screen.log> <seconds_before_action> <action: hup|keys:<python-escaped>|none> <seconds_after> -- cmd...
# Runs cmd in a 120x40 pty, records raw output, then performs the action (SIGHUP = terminal window closed).
import os, pty, sys, time, signal, select, struct, fcntl, termios

log, before, action, after = sys.argv[1], float(sys.argv[2]), sys.argv[3], float(sys.argv[4])
cmd = sys.argv[sys.argv.index("--") + 1:]
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp(cmd[0], cmd)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
out = open(log, "wb")

def pump(secs):
    end = time.time() + secs
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try:
                d = os.read(fd, 65536)
            except OSError:
                return False
            if not d:
                return False
            out.write(d); out.flush()
            # answer cursor-position queries so the TUI doesn't stall
            if b"\x1b[6n" in d:
                os.write(fd, b"\x1b[1;1R")
    return True

alive = pump(before)
t = time.strftime("%T")
if action == "hup":
    os.kill(pid, signal.SIGHUP)
elif action.startswith("keys:"):
    os.write(fd, action[5:].encode().decode("unicode_escape").encode())
print(f"{t} action {action}", flush=True)
pump(after)
try:
    wpid, st = os.waitpid(pid, os.WNOHANG)
    print("exited" if wpid else "still running", st, flush=True)
    if not wpid:
        os.kill(pid, signal.SIGKILL)
except ChildProcessError:
    print("exited", flush=True)
