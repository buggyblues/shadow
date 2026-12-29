"""Serial offline Docker reference workload. Run from Shadow root."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess
import sys
import time
import uuid

ASSETS = Path('apps/cloud/images/computer-access')


def instrument():
    source = (ASSETS / 'verify_cua.py').read_text()
    marks = [
        ("tool('write', path='probe.html', data=base64.b64encode(page).decode())", 'tool'),
        ("wait_page('15d9aa')", 'paint'),
        ("wait_page('bc49ea')", 'echo'),
    ]
    for anchor, key in marks:
        if source.count(anchor) != 1:
            raise ValueError('Probe changed: ' + key)
        source = source.replace(anchor, anchor + f"\nprint('{key}', flush=True)")
    return source + """
cg = Path('/sys/fs/cgroup')
stats = dict(line.split() for line in (cg/'cpu.stat').read_text().splitlines())
print(json.dumps(dict(peakMiB=int((cg/'memory.peak').read_text())/1048576,
                      cpuMs=int(stats['usage_usec'])/1000)))
"""


def summarize(rows):
    good = [r for r in rows if r['ok']]
    result = dict(total=len(rows), passed=len(good), failed=len(rows)-len(good))
    if good:
        for col in ('runMs', 'toolMs', 'paintMs', 'echoMs', 'totalMs', 'peakMiB', 'cpuMs'):
            values = sorted(row[col] for row in good)
            result[col] = {f'p{p}': round(values[math.ceil(p*len(values)/100)-1], 2)
                           for p in (50, 95, 99)}
    return result


def run(context, image, count, out):
    docker = ['docker', '--context', context]
    def read(*args):
        return subprocess.check_output(docker + list(args), timeout=20, text=True).strip()
    endpoint = read('context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}')
    if not endpoint.startswith('unix://'):
        raise ValueError('Only local Unix socket contexts are supported')
    digest = read('image', 'inspect', image, '--format', '{{.Id}}')
    probe = instrument()
    spec = ['--init', '--network=none', '--read-only', '--ulimit=core=0:0', '--user=1000:1000',
            '--cap-drop=ALL', '--security-opt=no-new-privileges',
            '--security-opt=seccomp=' + str((ASSETS / 'chromium-seccomp.json').resolve()),
            '--pids-limit=256', '--memory=1536m', '--cpus=1',
            '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777',
            '--tmpfs=/work:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700']
    env = dict(image=digest, probeSha256=hashlib.sha256(probe.encode()).hexdigest(),
               host=read('info', '--format', '{{.Architecture}} {{.NCPU}} {{.MemTotal}} {{.ServerVersion}}'))
    with out.open('x') as log:
        rows = []
        for i in range(count):
            name = 'shadow-rfc-' + uuid.uuid4().hex
            t = time.monotonic()
            def elapsed():
                return round((time.monotonic()-t)*1000, 2)
            row = dict(env, index=i, timestamp=time.time(), ok=False)
            try:
                read('run', '--rm', '-d', '--name', name, *spec, digest)
                row['runMs'] = elapsed()
                with subprocess.Popen(docker + ['exec', '-i', name, 'python3', '-I', '-'],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                      text=True) as cmd:
                    import threading
                    timer = threading.Timer(55, cmd.kill)
                    timer.start()
                    try:
                        cmd.stdin.write(probe)
                        cmd.stdin.close()
                        for line in cmd.stdout:
                            key = line.strip()
                            if key in ('tool', 'paint', 'echo'):
                                row[key+'Ms'] = elapsed()
                            elif key.startswith('{'):
                                row.update(json.loads(key))
                        cmd.wait()
                        row['totalMs'] = elapsed()
                        row['ok'] = cmd.returncode == 0 and all(
                            k in row for k in ('toolMs','paintMs','echoMs','peakMiB','cpuMs'))
                    finally:
                        timer.cancel()
            except (OSError, subprocess.SubprocessError, ValueError) as exc:
                row['error'] = type(exc).__name__
                print(exc, file=sys.stderr)
            finally:
                subprocess.run(docker + ['rm', '-f', name], check=True, timeout=20,
                               stdout=subprocess.DEVNULL)
            print(json.dumps(row), file=log, flush=True)
            rows.append(row)
            if not row['ok']:
                print(row, file=sys.stderr)
                if len(rows) >= 2 and not rows[-2]['ok']:
                    break
        print(json.dumps(summarize(rows), indent=2))
        if len(rows) != count or any(not row['ok'] for row in rows):
            sys.exit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--context')
    parser.add_argument('--image')
    parser.add_argument('--count', type=int, default=1)
    parser.add_argument('--summarize', action='store_true')
    parser.add_argument('path', type=Path)
    args = parser.parse_args()
    if args.summarize:
        print(json.dumps(summarize([json.loads(line) for line in args.path.read_text().splitlines()]), indent=2))
    elif args.image and args.context and args.count > 0:
        run(args.context, args.image, args.count, args.path)
    else:
        parser.error('Specify a local context, image and positive sample count')
