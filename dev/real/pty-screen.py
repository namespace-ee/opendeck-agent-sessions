# pty-screen.py <screen file> <dir> <argv...>: runs argv in a 120×40 pty in <dir> and appends its output to the screen
# file as plain text (escape sequences dropped), until argv ends or this gets SIGTERM, which it passes on. Answers
# cursor-position queries, as a terminal would, so TUIs don't wait for one. For dev/real/konsole.
import os, pty, re, select, signal, struct, sys, fcntl, termios

screen, cwd, argv = sys.argv[1], sys.argv[2], sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    try:
        os.chdir(cwd)
    except OSError:
        os.chdir(os.environ.get("HOME", "/"))
    os.execvp(argv[0], argv)
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))


def stop(*_):
    try:
        os.kill(pid, signal.SIGTERM)  # a TUI that ignores it gets SIGHUP when the pty closes below
    except ProcessLookupError:
        pass
    os.close(fd)
    os.waitpid(pid, 0)
    sys.exit(0)


signal.signal(signal.SIGTERM, stop)
ESC = re.compile(rb"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b[\]P_^][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78MDEc]")
with open(screen, "ab", buffering=0) as out:
    while True:
        r, _, _ = select.select([fd], [], [], 1)
        if not r:
            continue
        try:
            data = os.read(fd, 65536)
        except OSError:
            break
        if not data:
            break
        if b"\x1b[6n" in data:
            os.write(fd, b"\x1b[1;1R")
        out.write(re.sub(rb"[ \t]+", b" ", ESC.sub(b" ", data)))
os.waitpid(pid, 0)
