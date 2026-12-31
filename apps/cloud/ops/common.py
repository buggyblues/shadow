"""Shared primitives for the host-side Ninoid operator. No Docker socket mounts."""
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess as sp
import tempfile
import time

HERE = Path(__file__).resolve().parent
MIB = 1024 * 1024
MAX_HEADER = 64 * MIB
RELEASE = re.compile(r'[a-z0-9][a-z0-9._-]{0,95}')
BACKUP_ID = re.compile(r'[0-9]{8}T[0-9]{6}Z-[a-f0-9]{8}')
DIGEST = re.compile(r'[a-f0-9]{64}')
PAYLOADS = ('postgres.dump.gpg', 'rustfs.tar.gpg')
BUCKETS = ('ninoid-media', 'ninoid-workspaces')


class Failure(Exception):
    """Public diagnostic codes only. Do not include subprocess output or object names."""


def require(ok, code):
    if not ok:
        raise Failure(code)


def utc(now):
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime(now))


def private_dir(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = path.lstat()
    require(path.is_dir() and not path.is_symlink() and st.st_uid == os.getuid()
            and not st.st_mode & 0o077, 'permissions.directory')
    return path


def private_file(path):
    st = path.lstat()
    require(path.is_file() and not path.is_symlink() and st.st_uid == os.getuid()
            and not st.st_mode & 0o077, 'permissions.file')
    return path


def encoded(value):
    return (json.dumps(value, ensure_ascii=True, separators=(',', ':'), sort_keys=True) + '\n').encode()


def read(path, default=None):
    if not path.exists():
        return default
    return json.loads(private_file(path).read_bytes())


def sync_dir(directory):
    fd = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic(path, data):
    fd, name = tempfile.mkstemp(prefix='.write-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(encoded(data))
            f.flush()
            os.fsync(f.fileno())
        os.replace(name, path)
        sync_dir(path.parent)
    finally:
        Path(name).unlink(missing_ok=True)


def digest(path):
    with private_file(path).open('rb') as stream:
        h = hashlib.sha256()
        while chunk := stream.read(MIB):
            h.update(chunk)
        return h.hexdigest()


@contextlib.contextmanager
def exclusive(file):
    with file.open('ab') as f:
        try:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Failure('busy') from None
        yield


@contextlib.contextmanager
def deadline(seconds):
    def timeout(*_):
        raise Failure('timeout')
    old = signal.signal(signal.SIGALRM, timeout)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, old)


def run(args, limit=15, env=None, data=None):
    try:
        return sp.run(args, check=True, timeout=limit, input=data, stdout=sp.PIPE,
                      stderr=sp.DEVNULL, env=env).stdout
    except (OSError, sp.SubprocessError):
        raise Failure('command.' + Path(args[0]).name) from None


@contextlib.contextmanager
def process(args, code, stdin=sp.DEVNULL, stdout=sp.PIPE, env=None):
    child = sp.Popen(args, env=env, stdin=stdin, stdout=stdout, stderr=sp.DEVNULL)
    try:
        yield child
        if child.stdin:
            child.stdin.close()
        require(child.wait(timeout=90) == 0, code)
    finally:
        if child.poll() is None:
            child.kill()
            child.wait()
        for pipe in (child.stdin, child.stdout):
            if pipe and not pipe.closed:
                with contextlib.suppress(BrokenPipeError):
                    pipe.close()


def parse_line(pipe, code):
    line = pipe.readline(MAX_HEADER + 1)
    require(line.endswith(b'\n') and len(line) <= MAX_HEADER, code)
    try:
        return json.loads(line)
    except (ValueError, UnicodeError):
        raise Failure(code) from None


def copy_stream(src, dest):
    h = hashlib.sha256()
    while chunk := src.read(MIB):
        h.update(chunk)
        dest.write(chunk)
    return h.hexdigest()


def image(ref):
    return run(['docker', 'image', 'inspect', '--format', '{{.Id}}', ref]).decode().strip()


def helper(mode):
    return ['node', '--input-type=commonjs', '-e', (HERE / 'store.cjs').read_text(), mode]


class Site:
    """Resolve active services on every invocation, including after a blue/green switch."""
    def __init__(self, root, project):
        require(re.fullmatch(r'ninoid(?:-[a-z0-9-]{1,40})?', project), 'config.project')
        self.root = Path(root).resolve(strict=True)
        self.project = project
        self.base = private_dir(self.root / 'ops-data')
        self.backups = private_dir(self.base / 'backups')
        self.key = self.base / 'recipient.asc'

    def config(self):
        allow = ('TAG', 'API_HOST', 'HUB_HOST', 'STUDIO_HOST')
        config = {}
        for row in (self.root / '.env').read_text().splitlines():
            name, _, value = row.partition('=')
            if name in allow:
                config[name] = value
        require(RELEASE.fullmatch(config['TAG']), 'config.tag')
        for key, label in zip(allow[1:], ('api', 'hub', 'studio')):
            expected = label + ('.ninoid.com' if self.project == 'ninoid' else '.ninoid.test:18443')
            require(config[key] == expected, 'config.host')
        yaml = (self.root / 'compose.yaml').read_text().partition('\nservices:\n')[2].partition('\nvolumes:\n')[0]
        services = {}
        for kind in ('accounts', 'creative', 'db', 'objects', 'gateway'):
            names = re.findall('^  (' + kind + r'(?:-[ab])?):\s*$', yaml, re.M)
            require(len(names) == 1, 'config.slots')
            services[kind] = self.project + '-' + names[0] + '-1'
        return config, services

    def node(self, mode):
        require(mode in ('snapshot', 'probe'), 'source.read_only')
        return ['docker', 'exec', '-i', self.config()[1]['accounts'], *helper(mode)]
