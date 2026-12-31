#!/usr/bin/env python3
"""User-level operator CLI. The only remote input is a non-secret recovery receipt."""
import argparse
import os
from pathlib import Path
import sys
import time

from backup import backup, bundles, inspect_bundle
from common import (BACKUP_ID, Failure, Site, atomic, digest, encoded, parse_line,
                    require)
from drill import drill
from monitor import monitor, status


def receipt(site, data):
    require(BACKUP_ID.fullmatch(data['id']), 'receipt.id')
    folder = site.backups / data['id']
    meta = inspect_bundle(folder)
    require(data['summary_sha256'] == digest(folder / 'summary.json')
            and data['ok'] is True and data['tables'] == meta['tables']
            and data['objects'] == sum(meta['buckets'].values())
            and data['object_bytes'] == meta['object_bytes'], 'receipt.mismatch')
    result = {'id': meta['id'], 'summary_sha256': data['summary_sha256'],
              'verified': int(time.time())}
    atomic(site.base / 'recovery.json', result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path.cwd())
    parser.add_argument('--project', default='ninoid')
    sub = parser.add_subparsers(dest='action', required=True)
    for command in ('backup', 'tick', 'latest', 'status', 'receipt'):
        sub.add_parser(command)
    sub.add_parser('monitor').add_argument('--deep', action='store_true')
    test = sub.add_parser('drill')
    test.add_argument('folder', type=Path)
    test.add_argument('--keys', type=Path, required=True)
    test.add_argument('--db-image')
    test.add_argument('--objects-image')
    args = parser.parse_args()
    if args.action == 'drill':
        result = drill(args.folder, args.keys, args.db_image, args.objects_image)
        atomic(args.folder.parent / ('verified-' + result['id'] + '.json'), result)
    else:
        site = Site(args.root, args.project)
        if args.action == 'tick':
            atomic(site.base / 'scheduled.json', {'checked': int(time.time())})
            result = backup(site, scheduled=True)
        elif args.action == 'backup':
            result = backup(site)
        elif args.action == 'status':
            result = status(site)
        elif args.action == 'latest':
            candidates = bundles(site.backups)
            require(candidates, 'backup.missing')
            result = inspect_bundle(candidates[0])
        elif args.action == 'receipt':
            result = receipt(site, parse_line(sys.stdin.buffer, 'receipt.invalid'))
        else:
            result = monitor(site, args.deep)
    if result:
        sys.stdout.buffer.write(encoded(result))
        return 0 if result.get('ok', True) else 2
    return 0


if __name__ == '__main__':
    os.umask(0o077)
    try:
        sys.exit(main())
    except Exception as exc:
        code = str(exc) if isinstance(exc, Failure) else type(exc).__name__
        print('ninoid-ops: ' + code, file=sys.stderr)
        sys.exit(0 if code == 'busy' and 'tick' in sys.argv else 1)
