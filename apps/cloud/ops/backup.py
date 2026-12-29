"""Read a single exported PG snapshot and the two stable S3 inventories."""
import contextlib
from datetime import datetime, timezone
import os
import re
import secrets
import shutil
import subprocess as sp
import tarfile
import time
from io import BytesIO

from common import (BACKUP_ID, BUCKETS, DIGEST, MAX_HEADER, MIB, PAYLOADS, RELEASE, Failure,
                    atomic, copy_stream, deadline, digest, encoded, exclusive, parse_line,
                    private_dir, private_file, process, read, require, run, sync_dir)

INTERVAL = 6 * 3600
DAY = 86400
LAYOUT = 'ninoid-backup-v1'


def bundles(folder):
    return sorted((p for p in folder.iterdir() if BACKUP_ID.fullmatch(p.name)), reverse=True)


def payloads(folder):
    return {file: {'bytes': private_file(folder / file).stat().st_size, 'sha256': digest(folder / file)}
            for file in PAYLOADS}


def inspect_bundle(folder, deep=True):
    require(BACKUP_ID.fullmatch(folder.name), 'backup.id')
    require(not folder.is_symlink() and folder.is_dir(), 'backup.directory')
    meta = read(folder / 'summary.json')
    require(meta and meta['format'] == LAYOUT and meta['id'] == folder.name, 'backup.summary')
    require(RELEASE.fullmatch(meta['release']) and DIGEST.fullmatch(meta['recipient']), 'backup.identity')
    require(set(meta['payloads']) == set(PAYLOADS), 'backup.files')
    require(set(meta['buckets']) == set(BUCKETS), 'backup.buckets')
    for name, stored in meta['payloads'].items():
        f = private_file(folder / name)
        require(stored['bytes'] == f.stat().st_size > 0 and DIGEST.fullmatch(stored['sha256']), 'backup.size')
        if deep:
            require(digest(f) == stored['sha256'], 'backup.digest')
    return meta


def expired(folder, now):
    kept_days = set()
    for i, path in enumerate(bundles(folder)):
        dt = datetime.strptime(path.name[:16], '%Y%m%dT%H%M%SZ').replace(tzinfo=timezone.utc)
        age = now - dt.timestamp()
        if i < 3 or age < 7 * DAY or (age < 30 * DAY and dt.date() not in kept_days):
            kept_days.add(dt.date())
            continue
        yield path


def rotate(folder, now):
    # Never rotate on failure, or delete unrecognized material.
    candidates = list(expired(folder, now))
    if not candidates:
        return
    for good in bundles(folder)[:3]:
        inspect_bundle(good)
    for path in candidates:
        inspect_bundle(path, deep=False)
        require({p.name for p in path.iterdir()} == {'summary.json', *PAYLOADS}, 'rotation.unexpected')
        for name in (*PAYLOADS, 'summary.json'):
            (path / name).unlink()
        path.rmdir()
    sync_dir(folder)


@contextlib.contextmanager
def encrypt(site, target):
    key = private_file(site.key)
    require(key.read_bytes().startswith(b'-----BEGIN PGP PUBLIC KEY BLOCK-----'), 'backup.recipient')
    gpg = ['gpg', '--no-options', '--homedir', private_dir(site.base / 'public-gpg'),
           '--batch', '--no-tty', '--no-autostart', '--no-auto-key-locate',
           '--trust-model', 'always', '--recipient-file', key, '--compress-algo', 'none',
           '--output', '-', '--encrypt']
    with target.open('xb') as out:
        with process(gpg, 'backup.encryption', stdin=sp.PIPE, stdout=out) as g:
            yield g.stdin
        out.flush()
        os.fsync(out.fileno())


def add(archive, name, size, body):
    info = tarfile.TarInfo(name)
    info.mode = 0o600
    info.size = size
    archive.addfile(info, body)


def add_json(archive, name, value):
    body = encoded(value)
    require(len(body) <= MAX_HEADER, 'backup.header_size')
    add(archive, name, len(body), BytesIO(body))


def capacity(directory, need):
    space = shutil.disk_usage(directory)
    require(space.free - need >= max(2 * 1024 * MIB, space.total // 20), 'backup.capacity')


def identity(services, tag):
    fmt = '{{.Config.Image}}'
    names = [services[k] for k in ('db', 'objects', 'accounts')]
    db, objects, accounts = run(['docker', 'inspect', '-f', fmt, *names]).decode().splitlines()
    require(accounts == 'ninoid-accounts:' + tag, 'backup.release')
    return {'db': db, 'objects': objects, 'accounts': accounts}


def produce(site, temp, name, start):
    cfg, services = site.config()
    tag = cfg['TAG']
    images = identity(services, tag)
    recipient = digest(site.key)
    capacity(temp, 0)
    with process(site.node('snapshot'), 'backup.snapshot', stdin=sp.PIPE) as reader:
        header = parse_line(reader.stdout, 'backup.inventory')
        info = header['info']
        token = info.pop('snapshot')
        require(re.fullmatch(r'[0-9A-Fa-f-]{5,80}', token), 'backup.snapshot_id')
        require(info['version'][:2] == '18', 'backup.pg_version')
        files = header['files']
        require(all(x['bucket'] in BUCKETS and x['size'] >= 0 for x in files), 'backup.objects')
        raw = sum(f['size'] for f in files)
        capacity(temp, int(info['bytes']) + raw + len(files) * 2048 + 16 * MIB)
        dump = ['docker', 'exec', services['db'], 'pg_dump', '--no-password', '-U', 'ninoid',
                '-d', 'ninoid', '--format=custom', '--lock-wait-timeout=30s', '--snapshot=' + token]
        with encrypt(site, temp / PAYLOADS[0]) as out:
            with process(dump, 'backup.pg_dump') as pg:
                pg_hash = copy_stream(pg.stdout, out)
        reader.stdin.write(encoded('dumped'))
        reader.stdin.close()
        header.update({'format': LAYOUT, 'id': name, 'release': tag,
                       'postgres_sha256': pg_hash, 'images': images})
        with encrypt(site, temp / PAYLOADS[1]) as out:
            with tarfile.open(mode='w|', fileobj=out, bufsize=128 * 1024) as tar:
                add_json(tar, 'manifest.json', header)
                for i, item in enumerate(files):
                    add(tar, f'objects/{i:08d}', item['size'], reader.stdout)
                hashes = parse_line(reader.stdout, 'backup.objects_changed')
                require(len(hashes) == len(files) and all(DIGEST.fullmatch(h) for h in hashes),
                        'backup.object_hash')
                require(not reader.stdout.read(1), 'backup.trailing')
                add_json(tar, 'sha256.json', hashes)
    require((cfg, services) == site.config() and recipient == digest(site.key), 'backup.config_changed')
    return {'format': LAYOUT, 'id': name, 'release': tag, 'recipient': recipient,
            'started': start, 'images': images, 'tables': len(header['state']['counts']),
            'buckets': {b: sum(f['bucket'] == b for f in files) for b in BUCKETS},
            'object_bytes': raw, 'database_bytes': int(info['bytes']),
            'payloads': payloads(temp), 'finished': int(time.time())}


def capture(site):
    start = int(time.time())
    name = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(start)) + '-' + secrets.token_hex(4)
    temp = site.backups / ('.incomplete-' + name)
    final = site.backups / name
    try:
        private_dir(temp)
        with deadline(3600):
            result = produce(site, temp, name, start)
            atomic(temp / 'summary.json', result)
            sync_dir(temp)
            temp.rename(final)
            sync_dir(site.backups)
            inspect_bundle(final)
            rotate(site.backups, time.time())
        return result
    finally:
        if temp.exists():
            shutil.rmtree(temp)


def backup(site, scheduled=False):
    path = site.base / 'backup.json'
    with exclusive(site.base / 'backup.lock'):
        now = int(time.time())
        last = read(path, {})
        if scheduled and last.get('ok') and 0 <= now - last['started'] < INTERVAL:
            observed = read(site.base / 'status.json', {})
            checks = observed.get('checks', {})
            defective = (observed.get('metrics', {}).get('backup_id') == last['id']
                         and any(checks.get('backup.' + key) is False
                                 for key in ('integrity', 'recipient', 'available')))
            if not defective and (site.backups / last['id'] / 'summary.json').exists():
                return None
        if scheduled and not last.get('ok') and 0 <= now - last.get('attempt', 0) < 300:
            return None
        status = {'attempt': now, 'ok': False, 'error': 'backup.running'}
        if last.get('id'):
            status['id'] = last['id']
        atomic(path, status)
        try:
            result = capture(site)
        except Exception as exc:
            code = str(exc) if isinstance(exc, Failure) else 'backup.' + type(exc).__name__
            atomic(path, {**status, 'error': code})
            raise Failure(code) from None
        atomic(path, {'ok': True, 'id': result['id'], 'started': result['started'],
                      'finished': result['finished'], 'attempt': now})
        return result
