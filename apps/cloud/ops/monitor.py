"""Aggregate checks, retain bounded samples and emit local incident transitions."""
import os
import syslog
import time

import probes
from backup import DAY, INTERVAL, inspect_bundle
from common import (BACKUP_ID, MIB, PAYLOADS, atomic, deadline, digest, encoded,
                    exclusive, read, require, utc)

HEARTBEAT = 180
REMINDER = 6 * 3600


def backup_probe(site, now, previous, checks, metrics, deep):
    checks['backup.available'] = False
    status = read(site.base / 'backup.json', {})
    running = status.get('error') == 'backup.running' and 0 <= now - status['attempt'] < 3600
    checks['backup.job'] = bool(status.get('ok') or running)
    if status.get('error'):
        metrics['backup_job'] = status['error']
    if (site.base / 'scheduled.json').is_file() or (site.base / 'cron-enabled.json').is_file():
        tick = read(site.base / 'scheduled.json')
        checks['backup.scheduler'] = bool(tick and -30 <= now - tick['checked'] < HEARTBEAT)
    # A job in flight must not hide an expired or missing previous snapshot.
    backup_id = status.get('id') or previous.get('backup_id')
    if not backup_id:
        return
    require(BACKUP_ID.fullmatch(backup_id), 'backup.id')
    folder = site.backups / backup_id
    metrics['backup_id'] = backup_id
    summary = inspect_bundle(folder, deep=False)
    checks['backup.available'] = True
    checks['backup.recipient'] = digest(site.key) == summary['recipient']
    age = now - summary['started']
    metrics['backup_age_seconds'] = age
    metrics['backup_bytes'] = sum(p['bytes'] for p in summary['payloads'].values())
    checks['backup.fresh'] = -30 <= age <= INTERVAL + 1800
    sig = [p.stat().st_mtime_ns for p in (folder / n for n in (*PAYLOADS, 'summary.json'))]
    previous_at = previous.get('verified', 0)
    if (deep or previous.get('backup_id') != backup_id or previous.get('signature') != sig
            or not 0 <= now - previous_at < 3600):
        inspect_bundle(folder, deep=True)
        previous_at = now
    metrics.update(verified=previous_at, signature=sig)
    checks['backup.integrity'] = True
    receipt = read(site.base / 'recovery.json')
    if receipt:
        metrics['drill_id'] = receipt['id']
        metrics['drill_age_seconds'] = now - receipt['verified']
        checks['recovery.recent'] = -30 <= now - receipt['verified'] <= 7 * DAY


def incident(name, kind, at, first, failures):
    return {'event': kind, 'check': name, 'time': utc(at), 'since': utc(first),
            'failures': failures, 'seconds': at - first}


def transitions(prior, checks, now):
    pending, events = {}, []
    for name in sorted(set(checks) | set(prior)):
        saved = prior.get(name, {})
        if name not in checks:
            # An unavailable probe must not resolve an earlier failure.
            pending[name] = saved
        elif checks[name]:
            if saved.get('notified'):
                events.append(incident(name, 'resolved', now, saved['first'], saved['failures']))
        else:
            count = saved.get('failures', 0) + 1
            first = saved.get('first', now)
            notified = saved.get('notified', 0)
            immediate = name.startswith(('backup.', 'policy.', 'ports.', 'restart.', 'monitor.'))
            if not notified and (immediate or count >= 2):
                events.append(incident(name, 'firing', now, first, count))
                notified = now
            elif notified and now - notified >= REMINDER:
                events.append(incident(name, 'reminder', now, first, count))
                notified = now
            pending[name] = {'first': first, 'failures': count, 'notified': notified}
    return pending, events


def append(path, row, limit):
    if path.is_file() and path.stat().st_size >= limit:
        older = path.with_suffix('.1.jsonl')
        if older.is_file():
            older.replace(path.with_suffix('.2.jsonl'))
        path.replace(older)
    with path.open('ab') as f:
        f.write(encoded(row))
        f.flush()
        os.fsync(f.fileno())


def record(site, before, checks, metrics, now):
    pending, events = transitions(before.get('incidents', {}), checks, now)
    state = {'time': utc(now), 'checked': now, 'ok': not pending, 'checks': checks,
             'metrics': metrics, 'incidents': pending}
    for event in events:
        append(site.base / 'alerts.jsonl', event, 2 * MIB)
        if site.project == 'ninoid':
            syslog.openlog('ninoid-ops')
            syslog.syslog(syslog.LOG_NOTICE if event['event'] == 'resolved' else syslog.LOG_ERR,
                          encoded(event).decode().strip())
    append(site.base / 'samples.jsonl', {'time': utc(now), 'failed': sorted(pending), **metrics}, 16 * MIB)
    atomic(site.base / 'status.json', state)
    return state


def monitor(site, deep=False):
    with exclusive(site.base / 'monitor.lock'):
        now = int(time.time())
        before = read(site.base / 'status.json', {})
        previous = before.get('metrics', {})
        checks, metrics = {}, {}
        checks['monitor.continuity'] = -30 <= now - before.get('checked', now) < HEARTBEAT
        try:
            with deadline(50):
                config, services = site.config()
                metrics['release'] = config['TAG']
                probes.host(site, checks, metrics)
                probes.containers(site, services, previous, checks, metrics)
                probes.web(site, config, checks, metrics)
                checks['monitor.execution'] = True
        except Exception:
            checks['monitor.execution'] = False
        try:
            with deadline(45):
                backup_probe(site, now, previous, checks, metrics, deep)
        except Exception:
            checks['backup.integrity'] = False
        return record(site, before, checks, metrics, now)


def status(site):
    state = read(site.base / 'status.json')
    require(state, 'monitor.missing')
    state['stale'] = not -30 <= time.time() - state['checked'] < HEARTBEAT
    state['ok'] = state['ok'] and not state['stale']
    return state
