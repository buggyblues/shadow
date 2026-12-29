"""Unprivileged interactive tools for an isolated, disposable workspace."""
import base64
import fcntl
import http.client
import json
import os
import pty
import secrets
import select
import signal
import socket
import struct
import subprocess
import sys
import termios
import time
from pathlib import Path

MAX = 1024 * 1024
ROOT = Path('/work')


def desktop():
    if os.getenv('COMPUTER_PRIVATE_HOME') == '1':
        deadline = time.monotonic() + 30
        while not Path('/tmp/home-ready').exists():
            if time.monotonic() > deadline:
                sys.exit(1)
            time.sleep(.05)
    os.makedirs('/tmp/home', mode=0o700, exist_ok=True)
    os.makedirs('/tmp/runtime', mode=0o700, exist_ok=True)
    # X11 clients launched by docker exec inherit the image's XAUTHORITY path.
    # Generate the per-session cookie on stdin, never in argv or the workspace.
    subprocess.run(['xauth', '-q'], input=f'add :1 . {secrets.token_hex(16)}\n',
                   text=True, check=True, timeout=5)
    display = subprocess.Popen([
        'Xtigervnc', ':1', '-geometry', '1280x800', '-depth', '24',
        '-nolisten', 'tcp', '-auth', os.environ['XAUTHORITY'], '-noreset',
        '-localhost', 'yes', '-rfbport', '5900', '-SecurityTypes', 'None',
        '-AlwaysShared', '1', '-AcceptSetDesktopSize', '0', '-FrameRate', '24',
        '-desktop', 'Ninoid',
    ])
    session = None
    try:
        for _ in range(100):
            if display.poll() is not None:
                raise RuntimeError('X server exited during startup')
            if Path('/tmp/.X11-unix/X1').exists() and subprocess.run(
                ['xdpyinfo'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2,
            ).returncode == 0:
                break
            time.sleep(.05)
        else:
            raise TimeoutError('Desktop display unavailable')
        session = subprocess.Popen(['dbus-run-session', '--', '/opt/desktop/session'])
        # A disconnected supervisor cannot leave a compute resource running indefinitely.
        stamp = Path('/tmp/access-alive')
        stamp.touch()
        while time.time() - stamp.stat().st_mtime < 45:
            if display.poll() is not None or session.poll() is not None:
                raise RuntimeError('Desktop session ended unexpectedly')
            time.sleep(3)
    finally:
        for process in (session, display):
            if process is not None and process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait()


def terminal():
    pid, master = pty.fork()
    if not pid:
        if os.getenv('NINOID_DRIVE') == '1':
            os.chdir('/projects')
            os.environ['PWD'] = '/projects'
        os.execv('/bin/sh', ['/bin/sh', '-i'])
    pending = b''
    try:
        while True:
            for fd in select.select([0, master], [], [])[0]:
                chunk = os.read(fd, 65536)
                if not chunk:
                    return
                if fd == master:
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
                    continue
                pending += chunk
                while b'\n' in pending:
                    line, pending = pending.split(b'\n', 1)
                    event = json.loads(line)
                    if 'cols' in event:
                        size = struct.pack('HHHH', event['rows'], event['cols'], 0, 0)
                        fcntl.ioctl(master, termios.TIOCSWINSZ, size)
                    else:
                        buf = event['input'].encode()
                        while buf:
                            buf = buf[os.write(master, buf):]
    finally:
        os.close(master)
        os.kill(pid, signal.SIGHUP)


def tunnel(port):
    for _ in range(60):
        try:
            conn = socket.create_connection(('127.0.0.1', port), timeout=2)
            break
        except ConnectionRefusedError:
            time.sleep(.1)
    else:
        return
    with conn:
        conn.settimeout(10)
        while True:
            for fd in select.select([0, conn], [], [])[0]:
                chunk = os.read(0, 65536) if fd == 0 else conn.recv(65536)
                if not chunk:
                    return
                if fd == 0:
                    conn.sendall(chunk)
                else:
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()


def directory(parts, create=False):
    fd = os.open(ROOT, os.O_DIRECTORY)
    try:
        for name in parts:
            if not name or name in ('.', '..') or '/' in name:
                raise ValueError()
            if create:
                try:
                    os.mkdir(name, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except Exception:
        os.close(fd)
        raise


def seed():
    stream = sys.stdin.buffer
    for entry in json.loads(stream.readline()):
        *parts, name = entry['name'].split('/')
        fd = directory(parts, True)
        try:
            if not name or name in ('.', '..'):
                raise ValueError()
            with os.fdopen(os.open(name, os.O_EXCL | os.O_CREAT | os.O_WRONLY, 0o600, dir_fd=fd), 'wb') as out:
                left = entry['bytes']
                while left:
                    data = stream.read(min(left, 65536))
                    if not data:
                        raise EOFError()
                    out.write(data)
                    left -= len(data)
        finally:
            os.close(fd)
    if stream.read() != b'END':
        raise EOFError()


def files(req):
    op = req['op']
    parts = req['path'].split('/') if req['path'] else []
    name = '' if op == 'list' else parts.pop()
    if op != 'list' and name in ('', '.', '..'):
        raise ValueError()
    fd = directory(parts)
    try:
        if op == 'list':
            items = []
            with os.scandir(fd) as entries:
                for item in entries:
                    if len(items) >= 1024:
                        break
                    if item.is_file(follow_symlinks=False) or item.is_dir(follow_symlinks=False):
                        items.append(dict(name=item.name, folder=item.is_dir(follow_symlinks=False),
                                          bytes=item.stat(follow_symlinks=False).st_size))
            return dict(items=items)
        if op == 'mkdir':
            os.mkdir(name, dir_fd=fd)
        elif op == 'delete':
            try:
                os.unlink(name, dir_fd=fd)
            except IsADirectoryError:
                os.rmdir(name, dir_fd=fd)
        elif op == 'read':
            with os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), 'rb') as f:
                data = f.read(MAX + 1)
                if len(data) > MAX:
                    raise ValueError()
                return dict(data=base64.b64encode(data).decode())
        elif op == 'write':
            data = base64.b64decode(req['data'], validate=True)
            if len(data) > MAX:
                raise ValueError()
            with os.fdopen(os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd), 'wb') as f:
                f.write(data)
        else:
            raise ValueError()
        return dict(ok=True)
    finally:
        os.close(fd)


mode = sys.argv[1]
if mode == 'desktop':
    desktop()
elif mode == 'seed':
    seed()
elif mode == 'terminal':
    terminal()
elif mode == 'tcp':
    tunnel(int(sys.argv[2]))
elif mode == 'files':
    for line in sys.stdin:
        try:
            print(json.dumps(files(json.loads(line))), flush=True)
        except Exception:
            print('{"error":true}', flush=True)
elif mode == 'preview':
    http = http.client.HTTPConnection('127.0.0.1', int(sys.argv[2]), timeout=6)
    http.request('GET', '/')
    response = http.getresponse()
    body = response.read(MAX + 1)
    if response.status == 200 and len(body) <= MAX:
        print(json.dumps(dict(html=body.decode('utf-8'))), flush=True)
