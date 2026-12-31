"""Private desktop state. Never walk /work, follow links or import guest code."""
import base64
import gzip
import io
import json
import os
from pathlib import Path
import re
import runpy
import sqlite3
import stat
import sys

ROOT = Path('/tmp/home')
LIMIT = 24 * 1024 * 1024
PROFILE = {'.browser/Local State', '.browser/Default/Preferences',
           '.browser/Default/Cookies', '.browser/Default/Network/Cookies',
           '.browser/Default/Bookmarks'}


# Profiles are data, not a portable shell installation. Exclude startup scripts,
# extensions, password databases, caches, crash reports and transient locks.
CLI = {'.config/gh/hosts.yml', '.config/glab-cli/config.yml',
       '.config/gcloud/credentials.db', '.config/gcloud/access_tokens.db',
       '.local/share/opencode/auth.json', '.codex/auth.json'}
EXTRA_LOGIN = {'.config/gcloud/application_default_credentials.json', '.aws/credentials',
       '.git-credentials', '.config/git/credentials', '.cache/huggingface/token',
       '.config/huggingface/token', '.npmrc'}
# Only follow the ancestors of the individual records we restore. A tool
# cache can have millions of entries and must never become part of a login.
PARENTS = {str(parent) for item in PROFILE | CLI | EXTRA_LOGIN for parent in Path(item).parents}
PARENTS.update({'.browser/Default/Local Storage', '.browser/Default/Local Storage/leveldb',
                '.browser/Default/IndexedDB'})
INDEX = re.compile(r'[.]browser/Default/IndexedDB/[^/]+[.]indexeddb[.]leveldb')
# Restore npm registry logins without persisting executable npm settings.
REGISTRY_AUTH = re.compile(
    r'//[A-Za-z0-9.-]+(?::[0-9]{1,5})?/(?:[A-Za-z0-9._-]+/)*'
    r':(?:_authToken|_auth|username|_password)=[^\x00-\x20]+')
LEVELDB = re.compile(
    r'[.]browser/Default/(?:Local Storage/leveldb|IndexedDB/[^/]+[.]indexeddb[.]leveldb)/'
    r'(?:CURRENT|MANIFEST-[0-9]+|[0-9]+[.](?:ldb|sst|log))')
READY = Path('/tmp/home-ready')


def allowed(name):
    return (isinstance(name, str) and len(name.encode()) <= 512 and '\0' not in name
            and all(part not in ('', '.', '..') for part in name.split('/'))
            and (name in PROFILE or name in CLI or LEVELDB.fullmatch(name) is not None
                 or (os.getenv('COMPUTER_PRIVATE_HOME') == '1'
                     and os.getenv('NINOID_DRIVE_LOGINS') == '1' and name in EXTRA_LOGIN)))


def validate_record(name, data):
    # Credential files can be replaced during rotation. A truncated value
    # would otherwise replace a usable checkpoint even on a clean shutdown.
    if name in ('.codex/auth.json', '.local/share/opencode/auth.json',
                '.config/gcloud/application_default_credentials.json'):
        if len(data) > 1024 * 1024 or not isinstance(json.loads(data), dict):
            raise ValueError()

    if name == '.npmrc' and any(not REGISTRY_AUTH.fullmatch(line) for line in data.decode().splitlines()):
        raise ValueError()


def snapshot():
    rows = []
    total = 0
    if ROOT.resolve() != ROOT:
        raise ValueError()
    def fail(error):
        raise error

    for parent, folders, files, fd in os.fwalk(ROOT, follow_symlinks=False, onerror=fail):
        prefix = Path(parent).relative_to(ROOT)
        folders[:] = [d for d in folders if str(prefix / d) in PARENTS or INDEX.fullmatch(str(prefix / d))]
        for filename in sorted(files):
            name = str(prefix / filename)
            if not allowed(name):
                continue
            info = os.stat(filename, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                continue
            if len(rows) >= 2048 or info.st_size > LIMIT:
                raise ValueError()
            if filename == 'Cookies' or name.endswith('.db'):
                # SQLite backup includes committed WAL pages. Anchor the parent
                # to the open descriptor on Linux and reject replaced files.
                path = Path('/proc/self/fd') / str(fd) / filename if sys.platform == 'linux' else ROOT / name
                for suffix in ('-wal', '-shm', '-journal'):
                    try:
                        sidecar = os.stat(filename + suffix, dir_fd=fd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
                    if not stat.S_ISREG(sidecar.st_mode) or sidecar.st_nlink != 1:
                        raise ValueError()
                source = sqlite3.connect(path.as_uri() + '?mode=ro', uri=True)
                copy = sqlite3.connect(':memory:')
                try:
                    def check_size(status, remaining, pages):
                        if pages * page_size > LIMIT - total:
                            raise ValueError()

                    page_size = source.execute('PRAGMA page_size').fetchone()[0]
                    source.backup(copy, pages=128, progress=check_size)
                    data = copy.serialize()
                    after = os.stat(filename, dir_fd=fd, follow_symlinks=False)
                    if (after.st_dev, after.st_ino, after.st_nlink) != (info.st_dev, info.st_ino, 1):
                        raise ValueError()
                finally:
                    source.close()
                    copy.close()
            else:
                handle = os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                with os.fdopen(handle, 'rb') as stream:
                    opened = os.fstat(handle)
                    if (opened.st_dev, opened.st_ino, opened.st_nlink) != (info.st_dev, info.st_ino, 1):
                        raise ValueError()
                    data = stream.read(LIMIT + 1)
                    after = os.stat(filename, dir_fd=fd, follow_symlinks=False)
                    if ((after.st_dev, after.st_ino, after.st_nlink, after.st_size,
                         after.st_ctime_ns, after.st_mtime_ns) !=
                        (opened.st_dev, opened.st_ino, 1, len(data),
                         opened.st_ctime_ns, opened.st_mtime_ns)):
                        raise ValueError()
            if name == '.npmrc':
                data = b''.join(line.strip().encode() + b'\n' for line in data.decode().splitlines()
                                if REGISTRY_AUTH.fullmatch(line.strip()))
                if not data:
                    continue
            validate_record(name, data)
            total += len(data)
            if total > LIMIT:
                raise ValueError()
            rows.append([name, False, base64.b64encode(data).decode()])
    return gzip.compress(json.dumps(rows).encode(), mtime=0)


def restore(data):
    # Runs before the display, terminal, tools or workspace are admitted.
    ROOT.mkdir(exist_ok=True, mode=0o700)
    if ROOT.resolve() != ROOT or any(ROOT.iterdir()):
        raise ValueError()
    if data:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
            contents = stream.read(2 * LIMIT + 1)
        if len(contents) > 2 * LIMIT:
            raise ValueError()
        rows = json.loads(contents)
        if not isinstance(rows, list) or len(rows) > 2048:
            raise ValueError()
        total = 0
        for name, executable, content in rows:
            if executable is not False or not allowed(name):
                raise ValueError()
            path = ROOT / name
            raw = base64.b64decode(content, validate=True)
            validate_record(name, raw)
            total += len(raw)
            if total > LIMIT:
                raise ValueError()
            for parent in reversed(path.relative_to(ROOT).parents):
                (ROOT / parent).mkdir(exist_ok=True, mode=0o700)
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600), 'wb') as stream:
                stream.write(raw)
    READY.touch()


if __name__ == '__main__':
    if sys.argv[1:] == ['restore']:
        restore(sys.stdin.buffer.read(2 * LIMIT))
    elif sys.argv[1:] in (['save'], ['close-save']):
        if sys.argv[1] == 'close-save':
            runpy.run_path('/opt/browser_pipe.py')['close_private']()
        sys.stdout.buffer.write(snapshot())
    else:
        sys.exit(2)
