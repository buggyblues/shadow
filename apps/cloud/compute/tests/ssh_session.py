"""Use the actual Rust CLI and OpenSSH with a project-only profile over pinned WSS."""
import base64
import fcntl
import json
import os
from pathlib import Path
import pty
import secrets
import select
import signal
import struct
import termios
import time
from sessions import connect, rpc, reject, until, wait_text


class OpenSSH:
    def __init__(self, computer):
        self.received = b""
        executable = os.path.abspath(os.environ["NINOID_TEST_CLI"])
        args = [executable, "-p", "demo", "ssh", computer]
        env = dict(os.environ, TERM="xterm-256color", LC_ALL="C")
        self.pid, self.tty = pty.fork()
        if self.pid == 0:
            os.execve(executable, args, env)
        self.resize(28, 120)

    def resize(self, rows, cols):
        fcntl.ioctl(self.tty, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def send(self, data):
        os.write(self.tty, data)

    def expect(self, needle, seconds=14):
        end = time.monotonic() + seconds
        while needle not in self.received and time.monotonic() < end:
            if select.select([self.tty], [], [], .1)[0]:
                try:
                    buf = os.read(self.tty, 8192)
                except OSError:
                    break
                if not buf:
                    break
                self.received += buf
                assert len(self.received) < 100000
        assert needle in self.received, (needle, self.received[-450:])
        self.received = self.received.split(needle, 1)[1]

    def finish(self, seconds=10):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            if select.select([self.tty], [], [], .01)[0]:
                try:
                    self.received += os.read(self.tty, 8192)
                except OSError:
                    pass
            exited, status = os.waitpid(self.pid, os.WNOHANG)
            if exited:
                self.pid = None
                os.close(self.tty)
                return os.waitstatus_to_exitcode(status)
            time.sleep(.025)
        raise AssertionError(("SSH client did not close", self.received[-300:]))

    def close(self):
        if self.pid:
            try:
                os.kill(self.pid, signal.SIGHUP)
                self.finish(3)
            except (ProcessLookupError, AssertionError):
                if self.pid:
                    os.kill(self.pid, signal.SIGKILL)
                    self.finish(3)


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE") == "1"
    name = "ssh-" + secrets.token_hex(4)
    def pc(op, expected=200, **params):
        return rpc(op, expected, computer=name, **params)
    def get():
        return pc("computer.get")
    def ready():
        row = get()
        return row if row["state"] == "ready" and row["online"] and not row["owner_mode"] else None
    def temporary():
        return set(Path("/tmp").glob("ninoid-ssh-*"))
    before = temporary()
    shell, ws = None, None
    try:
        pc("computer.create", preset="terminal", runtime="runc", cpu=500, mem=256, storageMiB=8)
        row = until(ready)
        assert "ssh" in row["sessionModes"], row["sessionModes"]
        assert pc("session.open", 409, mode="ssh")["error"] == "hold_required"
        pc("computer.hold")
        ws = connect(pc("session.open", mode="terminal"))
        wait_text(ws, b"work")
        ws.send_binary(b"export SHARED=4512; echo $((SHARED+2))\r")
        wait_text(ws, b"4514")
        reject(pc("session.open", mode="ssh"))
        ws.close()
        ws = None
        time.sleep(.5)
        started = time.monotonic()
        shell = OpenSSH(name)
        shell.expect(b"4514")
        shell.send(b"test $(id -u) = 1000 && echo $((SHARED+70))\r")
        shell.expect(b"4582")
        first = round((time.monotonic()-started)*1000)
        reject(pc("session.open", mode="terminal"))
        shell.resize(32, 98)
        time.sleep(.45)
        shell.send(b"stty size\r")
        shell.expect(b"31 98")  # tmux uses one status row
        shell.send(b"printf 'saved' > proof.txt; export SSH_ONLY=2709; echo $((SSH_ONLY+8))\r")
        shell.expect(b"2717")
        shell.send(b"\x02")
        time.sleep(.22)
        shell.send(b"d")
        assert shell.finish() == 0, shell.received[-200:]
        assert not (temporary()-before)
        time.sleep(.5)
        ws = connect(pc("session.open", mode="terminal"))
        wait_text(ws, b"work")
        ws.send_binary(b"echo $((SSH_ONLY+5)); cat proof.txt\r")
        wait_text(ws, b"2714")
        ws.close()
        ws = None
        time.sleep(.5)
        started = time.monotonic()
        shell = OpenSSH(name)
        shell.expect(b"2714")
        shell.send(b"echo $((SSH_ONLY+10))\r")
        shell.expect(b"2719")
        second = round((time.monotonic()-started)*1000)
        started = time.monotonic()
        pc("computer.release")
        shell.finish(12)
        closed = round((time.monotonic()-started)*1000)
        assert not (temporary()-before)
        next_row = until(ready)
        assert next_row["generation"] > row["generation"]
        assert pc("session.open", 409, mode="ssh")["error"] == "hold_required"
        job = pc("task.submit", tool="file.get", key="proof-"+name, input={"name": "proof.txt"})
        def done():
            data = rpc("task.get", id=job["id"])
            return data if data["state"] not in ("running", "queued") else None
        task = until(done)
        assert task["state"] == "succeeded" and base64.b64decode(task["result"]["data"]) == b"saved"
        return dict(test="ssh-session", openSsh=True, sharedShell=True, terminalResize=True,
                    firstCommandMs=first, reattachMs=second, releaseToExitMs=closed,
                    singleWriter=True, holdRequired=True, releaseFenced=True, keysCleaned=True,
                    savedFile=True, nonRoot=True)
    finally:
        if ws:
            ws.close()
        if shell:
            shell.close()
        state = pc("computer.get", (200, 404))
        if state.get("owner_mode"):
            pc("session.discard", confirm=name)
        if "state" in state:
            pc("computer.delete", confirm=name)
            until(lambda: get()["state"] == "deleted")


if __name__ == "__main__":
    print(json.dumps(exercise(), separators=(",", ":")))
