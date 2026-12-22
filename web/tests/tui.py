"""Drive the installed full-screen executable through a disposable PTY."""
import fcntl
import os
import pty
import re
import select
import signal
import struct
import sys
import termios
import time

binary, url = sys.argv[1:]
child, tty = pty.fork()
if child == 0:
    os.environ.update(TERM="xterm-256color", LANG="en_US.UTF-8")
    os.execv(binary, [binary, "--daemon", url, "tui", "--vim"])


def resize(rows, columns):
    fcntl.ioctl(tty, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


def drain(seconds):
    end = time.monotonic() + seconds
    # Drain output while waiting. A full PTY after resize blocks the event loop.
    while time.monotonic() < end:
        if select.select([tty], [], [], 0.035)[0]:
            os.read(tty, 65536)


def expect(text):
    output = bytearray()
    end = time.monotonic() + 8
    while time.monotonic() < end:
        if not select.select([tty], [], [], 0.15)[0]:
            continue
        part = os.read(tty, 65536)
        if not part:
            break
        output.extend(part)
        visible = re.sub(rb"\x1b\[[0-9;:?]*[a-zA-Z~]", b"", bytes(output))
        if text.encode() in visible:
            return
    raise AssertionError("Missing TUI output " + text + ": " + str(output[-300:]))


try:
    resize(44, 140)
    expect("Price plans")
    os.write(tty, b"?")
    expect("Type-First")
    os.write(tty, b"?")
    drain(0.15)
    os.write(tty, b"\x0b")
    expect("Quick Switcher")
    os.write(tty, b"\x1b")
    drain(0.2)
    resize(34, 98)
    drain(0.15)
    os.write(tty, b"i")
    expect("TYPE")
    os.write(tty, b"Hello from the terminal")
    drain(0.25)
    os.write(tty, b"\r")
    drain(1.5)
    os.write(tty, b"\x18q")
    end = time.monotonic() + 5
    while time.monotonic() < end:
        if select.select([tty], [], [], 0.1)[0]:
            try:
                os.read(tty, 65536)
            except OSError:
                pass
        pid, status = os.waitpid(child, os.WNOHANG)
        if pid:
            child = 0
            assert os.waitstatus_to_exitcode(status) == 0, status
            break
    assert not child, "TUI did not quit"
finally:
    os.close(tty)
    if child:
        os.kill(child, signal.SIGKILL)
        os.waitpid(child, 0)
