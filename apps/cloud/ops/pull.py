"""Pull only encrypted backup artifacts and verify them before atomic publication."""
import argparse
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

from backup import inspect_bundle
from common import (BACKUP_ID, PAYLOADS, Failure, digest, encoded, exclusive, private_dir,
                    read, require, run, sync_dir)

SSH = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15',
       '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes']
REMOTE = 'cd ninoid-cloud && /usr/bin/python3 -B ops/current/ninoid.py '


def fetch(host, destination, keys):
    remote = json.loads(run(['ssh', *SSH, host, REMOTE + 'latest'], limit=180))
    name = remote['id']
    require(BACKUP_ID.fullmatch(name), 'copy.id')
    require(digest(keys / 'recipient.asc') == remote['recipient'], 'copy.key')
    target = destination / name
    if target.exists():
        require(inspect_bundle(target) == remote, 'copy.existing')
        return name
    parent = Path(tempfile.mkdtemp(prefix='.pull-', dir=destination))
    try:
        folder = private_dir(parent / name)
        for file in ('summary.json', *PAYLOADS):
            path = folder / file
            run(['scp', '-q', *SSH, host + ':ninoid-cloud/ops-data/backups/' + name + '/' + file,
                 path], limit=3600)
            path.chmod(0o600)
            with path.open('rb') as f:
                os.fsync(f.fileno())
        require(inspect_bundle(folder) == remote, 'copy.mismatch')
        sync_dir(folder)
        folder.rename(target)
        sync_dir(destination)
    finally:
        shutil.rmtree(parent)
    return name


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host')
    parser.add_argument('destination', type=Path)
    parser.add_argument('--keys', type=Path, required=True)
    parser.add_argument('--ack', help='Record the local drill result of this backup ID on the server')
    a = parser.parse_args()
    require(re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9._@-]+', a.host), 'copy.host')
    dest = private_dir(a.destination)
    with exclusive(dest / 'pull.lock'):
        if a.ack:
            require(BACKUP_ID.fullmatch(a.ack), 'receipt.id')
            report = read(dest / ('verified-' + a.ack + '.json'))
            require(report and report.get('ok') and report['id'] == a.ack, 'receipt.unverified')
            data = {k: report[k] for k in ('id', 'ok', 'summary_sha256', 'tables', 'objects', 'object_bytes')}
            reply = json.loads(run(['ssh', *SSH, a.host, REMOTE + 'receipt'], data=encoded(data), limit=180))
            require(reply['id'] == a.ack, 'receipt.failed')
            print('Recovery receipt confirmed', a.ack)
        else:
            print(fetch(a.host, dest, a.keys))


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except Exception as exc:
        print(str(exc) if isinstance(exc, Failure) else type(exc).__name__, file=sys.stderr)
        sys.exit(1)
