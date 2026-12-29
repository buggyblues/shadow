"""Launch 32 one-shot file indexing jobs on a dedicated, idle Docker VM."""

import argparse
import concurrent.futures
import json
import os
import subprocess
import threading
import time
import uuid
from pathlib import Path

from compare import clock, docker, metrics, options

PAYLOAD = """
import hashlib,sqlite3,os
from pathlib import Path
os.chdir('/work')
with sqlite3.connect('index.db') as db:
    db.execute('CREATE TABLE assets(name TEXT PRIMARY KEY, size INTEGER)')
    for i in range(128):
        p=Path('asset-%03d'%i)
        p.write_bytes((p.name.encode()*8192)[:65536])
        db.execute('INSERT INTO assets VALUES (?,?)',(p.name,p.stat().st_size))
    db.commit()
    assert db.execute('SELECT sum(size) FROM assets').fetchone()[0]==8388608
    assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
    for (name,) in db.execute('SELECT name FROM assets ORDER BY name'):
        assert Path(name).read_bytes()==(name.encode()*8192)[:65536]
print('128 files OK')
"""


def batch(rt, n, image, idx):
    prefix = "sbjob-" + uuid.uuid4().hex[:12]
    names = [prefix + "-" + str(i) for i in range(n)]
    flags = [
        s.replace("1536m", "192m").replace("512m", "32m").replace("128m", "32m")
        for s in options(rt)
        if s != "-d"
    ]
    barrier = threading.Barrier(n + 1)

    def execute(name):
        barrier.wait()
        start = clock()
        try:
            run = subprocess.run(
                [
                    "docker",
                    "run",
                    "--name",
                    name,
                    *flags,
                    image,
                    "python3",
                    "-I",
                    "-c",
                    PAYLOAD,
                ],
                capture_output=True,
                text=True,
                check=False,
                timeout=100,
            )
            return {
                "seconds": round(clock() - start, 4),
                "ok": run.returncode == 0 and run.stdout.strip() == "128 files OK",
                "exit": run.returncode,
            }
        except subprocess.TimeoutExpired:
            return {"seconds": round(clock() - start, 4), "ok": False, "exit": None}

    def cleanup(name):
        subprocess.run(
            ["docker", "rm", "-f", name],
            stdout=subprocess.DEVNULL,
            timeout=20,
            check=False,
        )

    with concurrent.futures.ThreadPoolExecutor(n) as pool:
        c0, m0, a0 = metrics()
        if a0 < 5500:
            raise RuntimeError("Needs dedicated 7 GiB node")
        tasks = [pool.submit(execute, name) for name in names]
        peak = m0
        try:
            start = clock()
            barrier.wait()
            while not all(t.done() for t in tasks):
                peak = max(peak, metrics()[1])
                time.sleep(0.025)
            elapsed = clock() - start
            cpu = metrics()[0] - c0
            return {
                "runtime": rt,
                "image": image,
                "n": n,
                "round": idx,
                "peakMiB": round(peak - m0, 2),
                "elapsed": round(elapsed, 4),
                "cpu": round(cpu, 4),
                "jobs": [t.result() for t in tasks],
            }
        finally:
            list(pool.map(cleanup, names))


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--isolated", action="store_true", required=True)
    p.add_argument("file", type=Path)
    args = p.parse_args()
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
        for i, rt in enumerate(["runc", "runsc", "runsc", "runc"]):
            row = batch(rt, 32, image, i)
            print(json.dumps(row), file=out, flush=True)
            print(
                rt,
                row["elapsed"],
                row["cpu"],
                row["peakMiB"],
                sum(x["ok"] for x in row["jobs"]),
                flush=True,
            )
            time.sleep(1)
