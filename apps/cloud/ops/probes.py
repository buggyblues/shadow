"""Loopback HTTPS with production SNI and Docker/host probes. No outbound webhooks."""
from http.client import HTTPConnection
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import socket
import ssl
import time

from common import MIB, run


def check_desktop(base, stats):
    # Optional, protected and independent of the live accounts container.
    # Until explicitly provisioned this installation is storage-only.
    grants = stats['grants']
    path = base / 'desktop-users'
    if not path.exists():
        return not any(v for k, v in grants.items() if k != 'WORKSPACE')
    if path.is_symlink() or path.stat().st_mode & 0o077 or path.stat().st_uid != os.geteuid():
        return False
    actors = sorted(set(path.read_text().strip().split(',')))
    if not all(actors) or any(grants.get(k) != len(actors) for k in ('SANDBOX', 'SANDBOX_CODE', 'ACCESS')):
        return False
    expected = sha256(','.join(actors).encode()).hexdigest()
    return (stats.get('desktop') == expected and
            not any(v for k, v in grants.items() if k not in ('WORKSPACE', 'SANDBOX', 'SANDBOX_CODE', 'ACCESS')))


def https(authority, path, context):
    host, _, suffix = authority.partition(':')
    port = int(suffix or '443')
    with socket.create_connection(('127.0.0.1', port), timeout=2) as raw:
        with context.wrap_socket(raw, server_hostname=host) as sock:
            expiry = ssl.cert_time_to_seconds(sock.getpeercert()['notAfter'])
            client = HTTPConnection(host, port)
            client.auto_open = False
            client.sock = sock
            client.request('GET', path, headers={'Host': authority, 'Connection': 'close'})
            with client.getresponse() as reply:
                body = reply.getheader('Location', '').encode() if reply.status == 302 else reply.read(8 * MIB)
                return reply.status, body, expiry


def web(site, config, checks, metrics):
    public = site.project == 'ninoid'
    ctx = ssl.create_default_context(cafile=None if public else site.root / 'local-ca.pem')
    for name in ('api', 'hub', 'studio'):
        authority = config[name.upper() + '_HOST']
        start = time.monotonic()
        checks[name + '.tls'] = False
        tests = [('accounts', '/health', 200, lambda b: json.loads(b)['status'] == 'ok'),
                 ('creative', '/health/ready', 200, lambda b: json.loads(b)['status'] == 'ready')]
        if name == 'api':
            def oauth(body):
                methods = json.loads(body)
                metrics['providers'] = len(methods['providers'])
                return methods['issuer'] == 'https://' + authority and (
                    not public or set(methods['providers']) == {'google', 'github'})

            def catalog(body):
                items = json.loads(body)['items']
                metrics['packages'] = len(items)
                return any(i['id'] == 'ninoid.skill-store' and i['digest'] for i in items)

            def templates(body):
                index = json.loads(body)
                metrics['templates'] = len(index['items'])
                return any(i['id'] == index['defaultTemplateId'] for i in index['items'])

            tests.extend([
                ('oauth', '/api/auth/methods', 200, oauth),
                ('catalog', '/api/v1/workbench/catalog', 200, catalog),
                ('templates', '/api/v1/studio/project-templates', 200, templates),
                ('auth_gate', '/api/cloud/computers', 401,
                 lambda b: json.loads(b)['code'].lower() == 'authentication_required'),
            ])
        else:
            if name == 'studio':
                tests.append(('login_redirect', '/studio/', 302,
                              lambda b: b == b'/community/sign-in?returnTo=%2Fstudio%2F'))
            tests.append(('page', '/' if name == 'hub' else '/community/sign-in', 200,
                          lambda b: b'<html' in b.lower() and b'<script' in b.lower()))
        for kind, path, expected, validate in tests:
            try:
                code, body, expiry = https(authority, path, ctx)
                seconds = int(expiry - time.time())
                metrics[name + '_tls_seconds'] = seconds
                checks[name + '.tls'] = seconds > (14 * 86400 if public else 1800)
                checks[name + '.' + kind] = bool(code == expected and validate(body))
            except Exception:
                checks[name + '.' + kind] = False
        elapsed = int((time.monotonic() - start) * 1000)
        metrics[name + '_ms'] = elapsed
        checks[name + '.latency'] = elapsed < 4000


def containers(site, services, previous, checks, metrics):
    counts = {}
    fmt = ('{{.Id}} {{.State.Running}} {{with index .State "Health"}}{{.Status}}{{else}}none{{end}}'
           ' {{.State.OOMKilled}} {{.RestartCount}} {{len .HostConfig.PortBindings}}')
    for name, container in services.items():
        try:
            info = run(['docker', 'inspect', '--format', fmt, container], limit=3).decode().split()
            cid, running, health, oom, restarts, ports = info
            checks['docker.' + name] = running == 'true' and (
                health == 'healthy' or (name == 'gateway' and health == 'none'))
            checks['ports.' + name] = int(ports) == (2 if name == 'gateway' else 0)
            counts[name] = {'id': cid[:12], 'restarts': int(restarts)}
            prior = previous.get('containers', {}).get(name, {})
            checks['restart.' + name] = oom == 'false' and (
                cid[:12] != prior.get('id') or int(restarts) <= prior.get('restarts', 0))
        except Exception:
            checks['docker.' + name] = False
    metrics['containers'] = counts
    try:
        stats = json.loads(run(site.node('probe'), limit=8))
        metrics['pg_connections'] = stats['connections']
        metrics['pg_limit'] = stats['capacity']
        checks['postgres.capacity'] = stats['connections'] < stats['capacity'] * 0.85
        metrics['grants'] = stats['grants']
        checks['policy.compute'] = check_desktop(site.base, stats)
        checks['storage.authenticated'] = True
    except Exception:
        checks['storage.authenticated'] = False


def host(site, checks, metrics):
    usage = shutil.disk_usage(site.base)
    metrics['disk_free_mib'] = usage.free // MIB
    metrics['disk_free_pct'] = round(100 * usage.free / usage.total, 2)
    checks['host.disk'] = usage.free > max(2048 * MIB, usage.total * 0.15)
    st = os.statvfs(site.base)
    checks['host.inodes'] = not st.f_files or st.f_favail / st.f_files > 0.10
    metrics['load_per_cpu'] = round(os.getloadavg()[1] / (os.cpu_count() or 1), 2)
    checks['host.load'] = metrics['load_per_cpu'] < 1.5
    memory = Path('/proc/meminfo')
    if memory.exists():
        values = {line.split(':')[0]: int(line.split()[1]) for line in memory.read_text().splitlines()}
        metrics['memory_available_mib'] = values['MemAvailable'] // 1024
        checks['host.memory'] = values['MemAvailable'] > max(256 * 1024, values['MemTotal'] * 0.10)
