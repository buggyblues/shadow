"""Isolated Linux node benchmark. Only run on an empty disposable Docker VM."""

import argparse
import concurrent.futures
import hashlib
import json
import os
import subprocess
import threading
import time
import uuid
from pathlib import Path

here = Path(__file__).parent
assets = (
    here
    if (here / "verify_cua.py").exists()
    else here.parents[1] / "images/computer-access"
)
clock = time.monotonic
cg = Path("/sys/fs/cgroup")


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=45).strip()


def metrics():
    m = dict(line.split() for line in (cg / "memory.stat").read_text().splitlines())
    cpu = int((cg / "cpu.stat").read_text().split()[1]) / 1e6
    available = (
        int(Path("/proc/meminfo").read_text().split("MemAvailable:")[1].split()[0])
        / 1024
    )
    return cpu, sum(int(m[k]) for k in ("anon", "shmem", "kernel")) / 1048576, available


def guest(relaxed=False):
    v = (assets / "verify_cua.py").read_text()
    common = v.split("baseline = int(")[0]
    assert "wait_page('bc49ea')" in common
    common = common.replace(
        "{p.name for p in Path('/sys/class/net').iterdir()}",
        "{name for _,name in socket.if_nameindex()}",
    )
    common = common.replace("wait_page('15d9aa')", "wait_page('15d9aa')\nmark('paint')")
    common = common.replace("wait_page('bc49ea')", "wait_page('bc49ea')\nmark('echo')")
    base = (here / "desktop.py.inc").read_text()
    if relaxed:
        base = (
            base.replace("timeout=4", "timeout=35")
            .replace("+16", "+40")
            .replace("r=subprocess.Popen", 'mark("rfb")\nr=subprocess.Popen')
        )
        common = common.replace("timeout=8", "timeout=25").replace("+ 18", "+ 45")
    return base + "\n" + common + "\n" + (here / "renderer.py.inc").read_text()


def options(runtime):
    return [
        "--runtime=" + runtime,
        "--init",
        "-d",
        "--network=none",
        "--read-only",
        "--ulimit=core=0:0",
        "--user=1000:1000",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--security-opt=seccomp=" + str(assets / "chromium-seccomp.json"),
        "--pids-limit=256",
        "--memory=1536m",
        "--cpus=1",
        "--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=128m,mode=1777",
        "--tmpfs=/work:rw,nosuid,nodev,size=512m,uid=1000,gid=1000,mode=0700",
    ]


def renew(cid, finished):
    count = 0
    delay = 1.5
    while not finished.wait(delay):
        start = clock()
        docker("exec", cid, "touch", "/tmp/access-alive")
        count += 1
        delay = max(0, 1.5 - (clock() - start))
    return count


def batch(runtime, n, image, round_id, probe, supervised=False):
    prefix = "sbench-" + uuid.uuid4().hex[:12]
    flags = options(runtime)
    start = threading.Barrier(n + 1)

    finished = threading.Event()
    pulses = {}
    keepalive = concurrent.futures.ThreadPoolExecutor(n)

    def job(index):
        name = prefix + "-" + str(index)
        row = {"i": index, "ok": False}
        start.wait()
        begin = clock()
        try:
            cid = docker("run", "--name", name, *flags, image)
            if supervised:
                pulses[name] = keepalive.submit(renew, cid, finished)
            row["started"] = round(clock() - begin, 4)
            with subprocess.Popen(
                ["docker", "exec", "-i", cid, "python3", "-I", "-"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            ) as cmd:
                timer = threading.Timer(180 if supervised else 125, cmd.kill)
                timer.start()
                try:
                    cmd.stdin.write(probe)
                    cmd.stdin.close()
                    for line in cmd.stdout:
                        key = line.strip()
                        if key in ("desktop", "rfb", "paint", "echo"):
                            row[key] = round(clock() - begin, 4)
                        elif key.startswith("{"):
                            row.update(json.loads(key))
                    result = cmd.wait()
                    if result:
                        row["error"] = (
                            " ".join(cmd.stderr.read().strip().splitlines()[-2:])[:180]
                            if result > 0
                            else "timeout"
                        )
                finally:
                    timer.cancel()
            row["ok"] = result == 0 and all(
                row.get(k)
                for k in ("desktop", "paint", "echo", "pty", "vnc", "renderers")
            )
            group = cg / "docker" / cid
            if group.is_dir():
                row["pidLimitHits"] = int(
                    (group / "pids.events").read_text().split()[1]
                )
                row["oomKills"] = int(
                    dict(
                        l.split()
                        for l in (group / "memory.events").read_text().splitlines()
                    )["oom_kill"]
                )
                row["peakMiB"] = round(
                    int((group / "memory.peak").read_text()) / 1048576, 2
                )
        except (OSError, ValueError, IndexError, subprocess.SubprocessError) as exc:
            row["error"] = type(exc).__name__ + ":" + str(exc)[:120]
        return row

    cpu0, mem0, avail0 = metrics()
    assert avail0 > 1100
    samples = []
    names = [prefix + "-" + str(i) for i in range(n)]

    def remove(name):
        docker("rm", "-f", name)

    with concurrent.futures.ThreadPoolExecutor(n) as pool:
        tasks = [pool.submit(job, i) for i in range(n)]
        before = clock()
        start.wait()
        try:
            while not all(t.done() for t in tasks):
                samples.append(metrics())
                time.sleep(0.1)
            done = clock()
            jobs = [t.result() for t in tasks]
            samples.append(metrics())
            cpu1, _, _ = samples[-1]
            time.sleep(1)
            idle0 = metrics()
            time.sleep(2)
            idle1 = metrics()
        finally:
            finished.set()
            keepalive.shutdown(wait=True)
            list(pool.map(remove, names))
    return {
        "runtime": runtime,
        "renewals": [f.result() for f in pulses.values()],
        "n": n,
        "round": round_id,
        "image": image,
        "probe": hashlib.sha256(probe.encode()).hexdigest(),
        "elapsed": round(done - before, 3),
        "cpu": round(cpu1 - cpu0, 3),
        "peakMiB": round(max(x[1] for x in samples) - mem0, 2),
        "idleMiB": round(idle1[1] - mem0, 2),
        "idleCores": round((idle1[0] - idle0[0]) / 2, 3),
        "availableMiB": round(min(x[2] for x in samples), 2),
        "jobs": jobs,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("file", type=Path)
    ap.add_argument("--levels", type=int, nargs="+", default=[1, 4, 8, 12])
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--image", default="shadow-computer-access:verify-chromium")
    ap.add_argument("--isolated", action="store_true", required=True)
    ap.add_argument("--relaxed", action="store_true")
    ap.add_argument("--supervised", action="store_true")
    args = ap.parse_args()
    if (
        docker("ps", "-q")
        or docker("context", "show") != "default"
        or os.getenv("DOCKER_HOST")
    ):
        raise SystemExit("Requires idle local Docker")
    if max(args.levels) > 16 or min(args.levels) < 1:
        raise SystemExit("Out of bounds")
    image = docker("image", "inspect", args.image, "--format", "{{.Id}}")
    probe = guest(args.relaxed or args.supervised)
    if args.supervised:
        probe = (
            probe.replace("timeout=35", "timeout=100")
            .replace("+40", "+100")
            .replace("+ 45", "+ 80")
        )
    with args.file.open("x") as out:
        for n in args.levels:
            for i in range(args.rounds):
                for rt in ["runsc", "runc"] if i % 2 else ["runc", "runsc"]:
                    row = batch(rt, n, image, i, probe, args.supervised)
                    print(json.dumps(row), file=out, flush=True)
                    print(
                        rt,
                        n,
                        i,
                        sum(r["ok"] for r in row["jobs"]),
                        row["elapsed"],
                        row["cpu"],
                        row["peakMiB"],
                        row["availableMiB"],
                        flush=True,
                    )
                    if row["availableMiB"] < 650:
                        raise SystemExit("Memory guard")
                    time.sleep(1)


if __name__ == "__main__":
    main()
