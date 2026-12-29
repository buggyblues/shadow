"""Manage only this deployment's two lines in the non-root operator's crontab."""
import argparse
import os
from pathlib import Path
import shlex
import subprocess as sp
import sys

from common import Failure, Site, atomic, exclusive, private_file, require, run

BEGIN = '# ninoid-cloud operations begin'
END = '# ninoid-cloud operations end'


def schedule(text, root, enabled):
    require(text.count(BEGIN) == text.count(END) <= 1, 'schedule.invalid')
    if BEGIN in text:
        first, rest = text.split(BEGIN)
        require(END in rest and (not first or first.endswith('\n')), 'schedule.invalid')
        _, after = rest.split(END)
        require(not after or after.startswith('\n'), 'schedule.invalid')
        text = first + after.removeprefix('\n')
    if not enabled:
        return text
    require(not set(str(root)) & set('\n\r%'), 'schedule.path')
    prefix = '* * * * * (cd ' + shlex.quote(str(root)) + ' && /usr/bin/timeout -k 10 '
    entry = ' /usr/bin/python3 -B ops/current/ninoid.py '
    # No cron mail: incidents and scheduler failures are recorded locally.
    tick = prefix + '3700' + entry + 'tick) >/dev/null 2>&1 || /usr/bin/logger -t ninoid-ops backup-failed'
    watch = prefix + '115' + entry + 'monitor) >/dev/null 2>&1; rc=$?; if [ "$rc" -ne 0 ] && [ "$rc" -ne 2 ]; then /usr/bin/logger -t ninoid-ops monitor-failed; fi'
    return text + ('\n' if text and not text.endswith('\n') else '') + '\n'.join([BEGIN, tick, watch, END, ''])


def current():
    r = sp.run(['crontab', '-l'], stdout=sp.PIPE, stderr=sp.PIPE, env={**os.environ, 'LC_ALL':'C'})
    if r.returncode == 1 and r.stderr.startswith(b'no crontab for '):
        return ''
    require(r.returncode == 0, 'schedule.read')
    return r.stdout.decode()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['install', 'uninstall', 'check'])
    args = parser.parse_args()
    require(os.getuid() != 0, 'schedule.not_root')
    site = Site(Path.cwd(), 'ninoid')
    if args.action != 'uninstall':
        site.config()
        private_file(site.key)
        require((site.root / 'ops/current/ninoid.py').is_file(), 'schedule.entry')
        run(['systemctl', 'is-active', 'cron'])
    with exclusive(site.base / 'schedule.lock'):
        before = current()
        after = schedule(before, site.root, args.action != 'uninstall')
        if after != before:
            require(args.action != 'check', 'schedule.drift')
            require(before == current(), 'schedule.concurrent_update')
            run(['crontab', '-'], data=after.encode())
            require(after == current(), 'schedule.verify')
    if args.action == 'install':
        atomic(site.base / 'cron-enabled.json', {'enabled': True})
    if args.action == 'uninstall':
        (site.base / 'cron-enabled.json').unlink(missing_ok=True)
        (site.base / 'scheduled.json').unlink(missing_ok=True)
    print('ninoid-ops schedule ' + args.action + ' ok')


if __name__ == '__main__':
    os.umask(0o077)
    try:
        main()
    except Failure as exc:
        print(exc, file=sys.stderr)
        sys.exit(1)
