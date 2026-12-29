"""Linux-only, generated data. Exercise real FUSE, fsync and sealed offline recovery."""
import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import time


def measure(stage, start, **data):
    print(json.dumps(dict(stage=stage, seconds=round(time.monotonic() - start, 3), **data)), flush=True)


def exercise(args, base):
    binary, size, entries = str(Path(args.binary).resolve(strict=True)), args.mib, args.files
    secret, identity = secrets.token_bytes(32), secrets.token_hex(32)
    assert os.geteuid() != 0 and 1 <= size <= 4096 and 10 <= entries <= 400000
    assert shutil.disk_usage(base).free > (size * 5 + 2048) * (1 << 20)
    src, archive, restored = [base / name for name in ('test', 'vault', 'copy')]
    export = base / 'export'
    mount = export / 'projects'
    for directory in (src, archive, restored, export, mount):
        directory.mkdir(mode=0o700)
    export.chmod(0o555)

    def command(action, path, epoch):
        return [binary, action, str(path), identity, str(size + 128), str(entries + 40), str(epoch)]

    def offline(action, path, epoch=0, expect=True):
        opts = [str(archive)] if action in ('backup', 'recover', 'verify-backup') else []
        result = subprocess.run(command(action, path, epoch) + opts, input=secret,
                                capture_output=True, timeout=900, check=False)
        assert (result.returncode == 0) == expect, action
        if expect:
            return json.loads(result.stdout)['usage']

    @contextlib.contextmanager
    def attached(path, epoch):
        start = time.monotonic()
        with subprocess.Popen(command('mount', path, epoch) + [str(mount)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
            stop = threading.Event()

            def pulse():
                while not stop.wait(1):
                    p.stdin.write(b'.')
                    p.stdin.flush()

            p.stdin.write(secret)
            p.stdin.flush()
            try:
                assert json.loads(p.stdout.readline())['state'] == 'ready'
                assert os.path.ismount(mount)
                measure('attach', start)
                heartbeat = threading.Thread(target=pulse, daemon=True)
                heartbeat.start()
                try:
                    yield p.pid
                finally:
                    stop.set()
                    heartbeat.join()
                start = time.monotonic()
                p.stdin.write(b'Q')
                p.stdin.flush()
                saved = json.loads(p.stdout.readline())
                assert saved['state'] == 'closed' and p.wait(timeout=30) == 0
                measure('close', start, **saved['usage'])
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait()
                if os.path.ismount(mount):
                    subprocess.run(['fusermount3', '-u', str(mount)], check=True)

    def crash_after_sync(epoch):
        # A fresh synthetic lease, no live computer or operator key.
        with subprocess.Popen(command('mount', restored, epoch) + [str(mount)],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as p:
            try:
                p.stdin.write(secret)
                p.stdin.flush()
                assert json.loads(p.stdout.readline())['state'] == 'ready'
                assert os.path.ismount(mount)
                pack = mount / 'pack'
                with pack.open('xb') as stream:
                    stream.seek(9000000)
                    stream.write(b'fsync proof')
                    stream.flush()
                    os.fchmod(stream.fileno(), 0o750)
                    os.fsync(stream.fileno())
                os.link(pack, mount / 'same-pack')
                os.symlink('pack', mount / 'shortcut')
                directory = os.open(mount, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
            finally:
                if p.poll() is None:
                    p.kill()
                    p.wait(timeout=10)
                subprocess.run(['fusermount3', '-u', str(mount)], check=True)
    offline('init', src)
    with attached(src, 0) as pid:
        start = time.monotonic()
        expected = hashlib.sha256()
        with (mount / 'blob').open('xb', buffering=0) as f:
            for i in range(size):
                # Different deterministic incompressible data for each MiB.
                block = hashlib.shake_256(i.to_bytes(8, 'big')).digest(1 << 20)
                expected.update(block)
                assert f.write(block) == len(block)
            os.fsync(f.fileno())
        measure('write-fsync', start, mib=size)
        start = time.monotonic()
        for i in range(entries):
            (mount / str(i)).write_bytes(str(i).encode())
        peak = next(s for s in Path(f'/proc/{pid}/status').read_text().splitlines() if s.startswith('VmHWM:'))
        measure('small-writes', start, files=entries, peakKiB=int(peak.split()[1]))

    start = time.monotonic()
    usage = offline('backup', src)
    seq = usage['seq']
    snap = archive / f'{seq}.db'
    measure('backup-verified-source', start, bytes=snap.stat().st_size, sequence=seq)
    before = set(base.iterdir())
    start = time.monotonic()
    assert offline('verify-backup', base, seq)['seq'] == seq
    measure('verify-backup-temporary-restore', start)
    offline('verify-backup', base, seq + 1, False)
    assert before == set(base.iterdir())
    offline('recover', src, seq, False)
    offline('recover', restored, seq + 1, False)
    start = time.monotonic()
    assert offline('recover', restored, seq)['seq'] == seq
    measure('recover-verified-target', start)
    with attached(restored, seq):
        start = time.monotonic()
        actual = hashlib.sha256()
        with (mount / 'blob').open('rb') as f:
            for block in iter(lambda: f.read(1 << 20), b''):
                actual.update(block)
        assert actual.digest() == expected.digest()
        measure('read-sha256', start, mib=size)
        start = time.monotonic()
        assert sum(1 for _ in mount.iterdir()) == entries + 1
        for i in range(entries):
            assert (mount / str(i)).read_bytes() == str(i).encode()
        measure('small-reads', start, files=entries)
        start = time.monotonic()
        (mount / 'blob').unlink()
        descriptor = os.open(mount, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)
        assert not (mount / 'blob').exists()
        measure('unlink-fsync', start, mib=size)
        (mount / 'blob').write_bytes(b'new')
    # An immediate sleep can interrupt recycling. The name belongs to the
    # new inode after reattachment and the retired blocks stay invisible.
    usage = offline('stats', restored, seq)
    assert usage['used'] == sum(len(str(i)) for i in range(entries)) + 3
    with attached(restored, usage['seq']):
        assert (mount / 'blob').read_bytes() == b'new'
        start = time.monotonic()
        wal = restored / 'disk.db-wal'
        peak = wal.stat().st_size
        # Configured inode limit minus the restored files, root and new blob.
        expected_free = usage['files'] - (entries + 2)
        while os.statvfs(mount).f_ffree != expected_free:
            assert time.monotonic() - start < 900
            time.sleep(0.1)
            peak = max(peak, wal.stat().st_size)
        assert (mount / 'blob').read_bytes() == b'new'
        measure('recycled-after-reopen', start, sampledWalBytes=peak)
    last = offline('stats', restored, seq)
    crash_after_sync(last['seq'])
    start = time.monotonic()
    with attached(restored, last['seq']):
        pack = mount / 'pack'
        assert pack.stat().st_mode & 0o777 == 0o750
        assert pack.stat().st_ino == (mount / 'same-pack').stat().st_ino
        with (mount / 'shortcut').open('rb') as stream:
            stream.seek(8999998)
            assert stream.read() == bytes(2) + b'fsync proof'
        assert (mount / 'blob').read_bytes() == b'new'
        measure('recover-fsync-after-sigkill', start)
    export.chmod(0o700)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--binary', required=True)
    cli.add_argument('--mib', type=int, default=64)
    cli.add_argument('--files', type=int, default=1000)
    options = cli.parse_args()
    if not __debug__:
        cli.error('Run with assertions enabled')
    os.umask(0o077)
    directory = Path(tempfile.mkdtemp(prefix='development-drive-')).resolve()
    try:
        exercise(options, directory)
    finally:
        if not os.path.ismount(directory / 'export/projects'):
            if (directory / 'export').is_dir():
                (directory / 'export').chmod(0o700)
            shutil.rmtree(directory)
