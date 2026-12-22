"""Capture pairing output privately on a PTY with a specified screen size."""
import errno
import fcntl
import os
import pty
import struct
import subprocess
import sys
import termios

rows, cols = map(int, sys.argv[1:3])
parent, child = pty.openpty()
fcntl.ioctl(child, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
process = subprocess.Popen(sys.argv[3:], stdin=child, stdout=child, stderr=child)
os.close(child)
try:
    while True:
        try:
            chunk = os.read(parent, 65536)
        except OSError as err:
            if err.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
finally:
    os.close(parent)
    process.wait(timeout=5)
sys.exit(process.returncode)
