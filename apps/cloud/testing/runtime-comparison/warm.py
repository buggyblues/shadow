"""Measure repeated tool traffic after staggered provisioning on the dedicated test node."""

import argparse
import concurrent.futures
import json
import os
import subprocess
import threading
import time
import uuid
from pathlib import Path

from compare import assets, clock, docker, guest, metrics, options, renew

# Reuse only the fixture tool function from the shipping test.
fixture = (assets / "verify_cua.py").read_text()
payload = (
    fixture[: fixture.index("def wait_page")].replace("timeout=8", "timeout=25")
    + """
def timed(op, **kwargs):
    start = time.monotonic()
    value = tool(op, **kwargs)
    costs.append(round(time.monotonic()-start,5))
    return value

for i in range(5):
    costs=[]
    file = timed('read', path='probe.html')
    assert hashlib.sha256(base64.b64decode(file['data'])).hexdigest()==file['sha256']
    tab = timed('page',action='tabs')['tabs'][0][0]
    nodes = timed('page',action='inspect',tab=tab)['nodes']
    assert any(n['role']=='textbox' for n in nodes)
    timed('click', x=640, y=400)
    timed('type',text='abc')
    shot=timed('screenshot')
    assert (shot['width'],shot['height'])==(1280,800)
    assert hashlib.sha256(base64.b64decode(shot['data'])).hexdigest()==shot['sha256']
    print(json.dumps(costs),flush=True)
"""
)


def run(rt, n, image):
    prefix = "sbwarm-" + uuid.uuid4().hex[:10]
    names = [prefix + "-" + str(i) for i in range(n)]

    def execute(name, source, timeout):
        return subprocess.run(
            ["docker", "exec", "-i", name, "python3", "-I", "-"],
            input=source,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )

    finished = threading.Event()
    pulses = {}

    keepalive = concurrent.futures.ThreadPoolExecutor(n)

    def prepare(name):
        cid = docker("run", "--name", name, *options(rt), image)
        pulses[name] = keepalive.submit(renew, cid, finished)
        r = execute(name, guest(True), 125)
        if r.returncode:
            raise ValueError(r.stderr[-250:])
        return cid

    def task(name):
        start = clock()
        response = execute(name, payload, 100)
        return {
            "duration": round(clock() - start, 4),
            "exit": response.returncode,
            "steps": [json.loads(line) for line in response.stdout.splitlines()],
            "error": response.stderr[-160:],
        }

    _, base, baseavail = metrics()
    assert baseavail > n * 400
    with concurrent.futures.ThreadPoolExecutor(n) as pool:
        try:
            for i in range(0, n, 4):
                list(pool.map(prepare, names[i : i + 4]))
                if metrics()[2] < 950:
                    raise RuntimeError("Out of memory headroom")
            time.sleep(3)
            t0 = clock()
            cpu0, _, _ = metrics()
            time.sleep(15)
            cpu1, mem, avail = metrics()
            idle = (cpu1 - cpu0) / (clock() - t0)
            t1 = clock()
            tasks = [pool.submit(task, name) for name in names]
            peak = mem
            while not all(t.done() for t in tasks):
                peak = max(peak, metrics()[1])
                time.sleep(0.05)
            elapsed = clock() - t1
            cpu2, _, _ = metrics()
            finished.set()
            return {
                "renewals": [pulses[name].result() for name in names],
                "runtime": rt,
                "n": n,
                "image": image,
                "idleCores": round(idle, 4),
                "idleMiB": round(mem - base, 2),
                "peakMiB": round(peak - base, 2),
                "idleAvailableMiB": round(avail, 2),
                "cpu": round(cpu2 - cpu1, 3),
                "elapsed": round(elapsed, 3),
                "jobs": [t.result() for t in tasks],
            }
        finally:
            finished.set()
            keepalive.shutdown(wait=True)

            def clean(name):
                subprocess.run(
                    ["docker", "rm", "-f", name],
                    stdout=subprocess.DEVNULL,
                    timeout=30,
                    check=False,
                )

            list(pool.map(clean, names))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--isolated", action="store_true", required=True)
    parser.add_argument("--n", type=int, choices=range(1, 13), default=12)
    parser.add_argument("file", type=Path)
    args = parser.parse_args()
    if (
        docker("ps", "-q")
        or docker("context", "show") != "default"
        or os.getenv("DOCKER_HOST")
    ):
        raise SystemExit("Requires idle local Docker")
    image = docker(
        "image",
        "inspect",
        "shadow-computer-access:verify-chromium",
        "--format",
        "{{.Id}}",
    )
    with args.file.open("x") as out:
        for rt in ("runc", "runsc"):
            row = run(rt, args.n, image)
            print(json.dumps(row), file=out, flush=True)
            print(
                rt,
                row["elapsed"],
                row["idleMiB"],
                row["cpu"],
                sum(len(j["steps"]) for j in row["jobs"]),
                flush=True,
            )
            time.sleep(2)
