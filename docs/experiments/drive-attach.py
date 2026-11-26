# Drives `claude attach <id>` in a pty: waits, sends keys, then Ctrl+Z. Usage: drive-attach.py <id> <keys...>
import os, pty, sys, time, select
sid, keys = sys.argv[1], sys.argv[2:]
pid, fd = pty.fork()
if pid == 0:
    os.environ["TERM"] = "xterm-256color"
    os.execvp("claude", ["claude", "attach", sid])
def pump(t):
    end = time.time() + t; buf = b""
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2)
        if r:
            try: buf += os.read(fd, 65536)
            except OSError: break
    return buf
pump(6)
for k in keys:
    os.write(fd, k.encode().decode("unicode_escape").encode()); pump(2)
pump(4)
os.write(fd, b"\x1a"); out = pump(4)
r = os.waitpid(pid, os.WNOHANG)
print("attach exited after Ctrl+Z:", r != (0, 0), r)
