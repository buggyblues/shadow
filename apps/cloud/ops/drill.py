"""Restore only to a fresh internal Docker network. No live endpoints or host mounts."""
import contextlib
import json
import os
import re
import secrets
import subprocess as sp
import tarfile
import time

from backup import inspect_bundle
from common import (DIGEST, MAX_HEADER, MIB, PAYLOADS, Failure, copy_stream,
                    deadline, digest, encoded, helper, image, parse_line, private_dir,
                    process, require, run, utc)


def gpg(keys):
    return ['gpg', '--no-options', '--homedir', private_dir(keys / 'gnupg'),
            '--batch', '--no-tty', '--no-auto-key-locate', '--no-auto-key-retrieve']


def authenticate(folder, keys, meta):
    require(meta['recipient'] == digest(keys / 'recipient.asc'), 'recovery.wrong_key')
    # Verify both OpenPGP messages before sending any plaintext to pg_restore.
    for filename in PAYLOADS:
        output = run([*gpg(keys), '--status-fd', '1', '--output', os.devnull,
                      '--yes', '--decrypt', folder / filename], limit=1800)
        require(b'[GNUPG:] DECRYPTION_OKAY' in output and b'[GNUPG:] DECRYPTION_KEY' in output,
                'recovery.encryption')


@contextlib.contextmanager
def decrypt(path, keys):
    with process([*gpg(keys), '--output', '-', '--decrypt', path], 'recovery.decrypt') as p:
        yield p.stdout
        while p.stdout.read(MIB):
            pass


def member(tar, name, size=None):
    record = tar.next()
    require(record and record.name == name and record.isreg() and not record.sparse, 'recovery.member')
    require((0 <= record.size <= MAX_HEADER if size is None else record.size == size),
            'recovery.length')
    return tar.extractfile(record)


def restore_objects(folder, keys, meta, pg_sha, cmd, env):
    with decrypt(folder / PAYLOADS[1], keys) as pipe:
        with tarfile.open(mode='r|', fileobj=pipe, bufsize=128 * 1024) as tar:
            data = json.load(member(tar, 'manifest.json'))
            for part in ('format', 'id', 'release', 'images'):
                require(data[part] == meta[part], 'recovery.identity')
            require(data['postgres_sha256'] == pg_sha, 'recovery.database_digest')
            files = data['files']
            require(len(files) == sum(meta['buckets'].values()), 'recovery.inventory')
            require(sum(f['size'] for f in files) == meta['object_bytes'], 'recovery.bytes')
            with process(cmd, 'recovery.objects', stdin=sp.PIPE, env=env) as worker:
                worker.stdin.write(encoded({'files': files, 'state': data['state']}))
                actual = []
                for i, f in enumerate(files):
                    obj = member(tar, f'objects/{i:08d}', f['size'])
                    actual.append(copy_stream(obj, worker.stdin))
                require(actual == json.load(member(tar, 'sha256.json')), 'recovery.object_digest')
                require(tar.next() is None, 'recovery.trailing')
                worker.stdin.write(encoded(actual))
                worker.stdin.close()
                verified = parse_line(worker.stdout, 'recovery.object_readback')
                require(verified['tables'] == meta['tables'] and verified['objects'] == len(files),
                        'recovery.counts')
                return verified


def wait_ready(cmd):
    end = time.monotonic() + 90
    while time.monotonic() < end:
        try:
            run(cmd, limit=5)
            return
        except Failure:
            time.sleep(1)
    raise Failure('recovery.startup')


def local_images(meta, db, objects):
    refs = meta['images']
    account = 'ninoid-accounts:' + meta['release']
    require(refs['accounts'] == account, 'recovery.accounts')
    db = db or refs['db']
    objects = objects or refs['objects']
    require(re.fullmatch(r'postgres(:18[.a-z0-9-]*|@sha256:[a-f0-9]{64})', db), 'recovery.postgres')
    require(re.fullmatch(r'rustfs/rustfs(:[a-z0-9._-]+|@sha256:[a-f0-9]{64})', objects),
            'recovery.rustfs')
    # The operator preloads these images. Never download code on an archive's instructions.
    return {k: image(ref) for k, ref in [('db', db), ('objects', objects), ('accounts', account)]}


@contextlib.contextmanager
def isolated(images):
    project = 'ninoid-drill-' + secrets.token_hex(8)
    label = 'ninoid.drill=' + project
    network = run(['docker', 'network', 'create', '--internal', '--label', label, project]).decode().strip()
    require(DIGEST.fullmatch(network), 'recovery.network')
    db, store, importer = [project + '-' + name for name in ('db', 'objects', 'reader')]
    args = ['docker', 'run', '--pull=never', '--rm', '--network', project, '--label', label,
            '--security-opt', 'no-new-privileges:true', '--log-driver', 'none',
            '--memory', '1g', '--memory-swap', '1g', '--pids-limit', '256']
    env = {**os.environ, 'POSTGRES_USER': 'ninoid', 'POSTGRES_DB': 'ninoid',
           'POSTGRES_PASSWORD': secrets.token_hex(32), 'RUSTFS_ACCESS_KEY': secrets.token_hex(10),
           'RUSTFS_SECRET_KEY': secrets.token_hex(24)}
    env.update(MINIO_ACCESS_KEY=env['RUSTFS_ACCESS_KEY'], MINIO_SECRET_KEY=env['RUSTFS_SECRET_KEY'],
               MINIO_ENDPOINT='restore-objects', NINOID_DRILL='isolated',
               DATABASE_URL='postgresql://ninoid:' + env['POSTGRES_PASSWORD'] + '@restore-db:5432/ninoid')
    try:
        run([*args, '-d', '--name', db, '--network-alias', 'restore-db',
             '--tmpfs', '/var/lib/postgresql:rw,nosuid,nodev,size=1g',
             '-e', 'POSTGRES_USER', '-e', 'POSTGRES_DB', '-e', 'POSTGRES_PASSWORD', images['db']], env=env)
        run([*args, '-d', '--name', store, '--network-alias', 'restore-objects',
             '--tmpfs', '/data:rw,nosuid,nodev,uid=10001,gid=10001,size=2g',
             '-e', 'RUSTFS_ACCESS_KEY', '-e', 'RUSTFS_SECRET_KEY', '-e', 'RUSTFS_CONSOLE_ENABLE=false',
             images['objects'], '/data'], env=env)
        # Wait for the final TCP server, not the init-time Unix socket.
        wait_ready(['docker', 'exec', db, 'pg_isready', '-h', '127.0.0.1', '-U', 'ninoid', '-d', 'ninoid'])
        wait_ready(['docker', 'exec', store, 'curl', '-fsS', 'http://127.0.0.1:9000/health'])
        cmd = [*args, '--read-only', '--cap-drop', 'ALL', '--name', importer, '-i',
               '-e', 'DATABASE_URL', '-e', 'MINIO_ENDPOINT', '-e', 'NINOID_DRILL',
               '-e', 'MINIO_ACCESS_KEY', '-e', 'MINIO_SECRET_KEY', images['accounts'], *helper('restore')]
        yield db, cmd, env
    finally:
        # Scope all cleanup to the fresh random label. Never prune by name or globally.
        ids = run(['docker', 'ps', '-aq', '--filter', 'label=' + label]).decode().split()
        if ids:
            run(['docker', 'rm', '-fv', *ids], limit=60)
        run(['docker', 'network', 'rm', network], limit=30)


def drill(folder, keys, db_image=None, objects_image=None):
    started = time.monotonic()
    meta = inspect_bundle(folder)
    images = local_images(meta, db_image, objects_image)
    with deadline(3600):
        authenticate(folder, keys, meta)
        with isolated(images) as (db, cmd, env):
            with decrypt(folder / PAYLOADS[0], keys) as postgres:
                restore = ['docker', 'exec', '-i', db, 'pg_restore', '-U', 'ninoid',
                           '-d', 'ninoid', '--exit-on-error', '--single-transaction', '--no-password']
                with process(restore, 'recovery.pg_restore', stdin=sp.PIPE, stdout=sp.DEVNULL) as p:
                    pg_sha = copy_stream(postgres, p.stdin)
            verified = restore_objects(folder, keys, meta, pg_sha, cmd, env)
    result = {'ok': True, 'id': meta['id'], 'release': meta['release'], **verified,
              'completed': utc(time.time()), 'seconds': round(time.monotonic() - started, 2),
              'buckets': meta['buckets'], 'object_bytes': meta['object_bytes'],
              'summary_sha256': digest(folder / 'summary.json'), 'images': images}
    return result
