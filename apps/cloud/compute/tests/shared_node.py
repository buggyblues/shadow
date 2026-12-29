"""Native shared-node rehearsal. Requires a dedicated 'shared-x' disposable
--standby home and the two test tenants in README. Never target an existing fleet.
Only the test supervisor's verified node process is interrupted.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import signal
import ssl
import tempfile
import time

import websocket

from native import checked, home, http, instance, run
from service_terms import candidates, ms, status, until, verified_children

TENANTS = ("north", "south")
NAME = "lab-" + secrets.token_hex(5)
BYTES = 224 * 1048576


def guard():
    if not __debug__ or os.environ.get("NINOID_TEST_DISPOSABLE") != "1":
        raise RuntimeError("Explicit disposable home with assertions enabled required")
    assert (home / "cluster").read_text().strip() == "shared-x"
    assert re.fullmatch("nc-[a-f0-9]{20}", instance)
    assert not (home / "database.json").exists()
    checked(instance + "-db")
    s = status()
    assert s["name"] == "shared-x" and s["tenants"] == 2 and s["nodes"] == 1
    assert not s["computers"] and not s["paused"] and s["reservedQueue"] == 4
    node, = run("nodes", "list")["items"]
    assert node["pool"] == "shared" and node["driver"] == "native" and node["owner"] is None
    assert node["runtimes"] == node["offered"] == ["systrap"] and node["online"]
    for t in TENANTS:
        v = http(t, {"op": "whoami"})
        assert v["project"] == "work" and v["tenant"] == t
    until(candidates)


def pc(t, op, code=200, **fields):
    return http(t, dict(op=op, computer=NAME, **fields), code)


def ready(t):
    c = pc(t, "computer.get")
    return c if c["online"] and c["state"] == "ready" else None


def inspect(t):
    c = until(lambda: ready(t))
    assert c["tenant"] == t and c["runtime"] == "systrap"
    env = f'c{c["id"]}-g{c["generation"]}'
    info = checked(f"{instance}-vm1-{env}", env)
    cfg = info["HostConfig"]
    assert cfg["Runtime"] == "runsc" and info["Config"]["User"] == "1000:1000"
    assert cfg["NetworkMode"] == "none" and not cfg["Privileged"] and not info["Mounts"]
    assert cfg["ReadonlyRootfs"] and "no-new-privileges" in cfg["SecurityOpt"]
    assert cfg["Memory"] == cfg["MemorySwap"] == BYTES
    assert cfg["PidsLimit"] == 140 and cfg["NanoCpus"] == 500000000
    assert re.fullmatch("[0-9a-f]{64}", info["Id"])
    group = next(p for p in (Path("/sys/fs/cgroup/docker") / info["Id"],
        Path("/sys/fs/cgroup/system.slice") / ("docker-" + info["Id"] + ".scope")) if p.is_dir())
    quota, period = map(int, (group / "cpu.max").read_text().split())
    assert quota * 2 == period and int((group / "pids.max").read_text()) == 140
    assert int((group / "memory.max").read_text()) == BYTES
    assert int((group / "memory.swap.max").read_text()) == 0
    return group


def verify(t):
    v = run("task", "run", NAME, "system.info", "--key", NAME + "-info", profile=t)["result"]
    assert "gvisor" in v["kernel"] and v["uid"] == "1000" and not v["hasDocker"]
    assert v["noNewPrivs"] == "1" and int(v["cap"], 16) == 0


def readback(t, name, data):
    with tempfile.TemporaryDirectory() as tmp:
        dst = Path(tmp) / "local"
        run("files", "get", NAME, name, str(dst), profile=t)
        assert dst.read_bytes() == data


def isolate():
    receipts = {}
    for t in TENANTS:
        verify(t)
        args = ("files", "put", NAME, "same.txt", "-", "--key", NAME + "-save")
        receipt = run(*args, profile=t, stdin=t.encode())
        assert run(*args, profile=t, stdin=t.encode())["id"] == receipt["id"]
        receipts[t] = receipt["id"]
    assert len(set(receipts.values())) == 2
    for t, other in zip(TENANTS, reversed(TENANTS)):
        run("task", "get", str(receipts[other]), error="not_found", profile=t)
        readback(t, "same.txt", t.encode())


def sample(group):
    stat = dict(s.split() for s in (group / "cpu.stat").read_text().splitlines())
    return [int(stat["usage_usec"]), int(stat["nr_throttled"]),
            int((group / "memory.current").read_text()), int((group / "memory.peak").read_text())]


def batch(groups, tenants, phase, count):
    """Identical keys and paths in both projects. Time includes retries and queueing."""
    items = [(t, i) for i in range(count) for t in tenants]
    def one(pair):
        t, i = pair
        text = f"{t} report {phase} {i}"
        params = dict(context=NAME, tool="report.create", key=f"{NAME}-{phase}-{i}",
                      input={"name": f"reports/{phase}-r{i}.md", "text": text})
        blocked = 0
        while ms(start) < 45000:
            j = pc(t, "task.dispatch", (200, 429), observeMs=1000, **params)
            if "error" in j:
                assert j["error"] == "tenant_full" and j["retryAfterMs"] > 0, j["error"]
                blocked += 1
                time.sleep(j["retryAfterMs"] / 1000)
                continue
            if j["state"] == "succeeded":
                assert j["result"]["sha256"] == hashlib.sha256(text.encode()).hexdigest()
                assert params["input"]["name"] == j["result"]["name"]
                return (t, j["id"], ms(start), blocked)
            assert j["state"] in ("queued", "running"), j["state"]
            time.sleep(.07)
        raise TimeoutError("reports")
    before = {t: sample(g) for t, g in groups.items()}
    with ThreadPoolExecutor(max_workers=len(items)) as pool:
        start = time.monotonic()
        jobs = list(pool.map(one, items))
        elapsed = ms(start)
    after = {t: sample(g) for t, g in groups.items()}
    assert len({x[1] for x in jobs}) == len(items)
    result = dict(phase=phase, clients=len(items), elapsedMs=elapsed,
                  perSecond=round(len(items)*1000/elapsed, 2), resources={}, results={})
    for t in groups:
        a, b = before[t], after[t]
        result["resources"][t] = dict(cpuUs=b[0]-a[0], throttledPeriods=b[1]-a[1],
            startBytes=a[2], endBytes=b[2], peakBytes=b[3])
    for t in tenants:
        times = sorted(x[2] for x in jobs if x[0] == t)
        assert len(times) == count
        percentiles = {f"p{p}": times[math.ceil(count*p/100)-1] for p in [50, 95, 99]}
        result["results"][t] = dict(count=count, backpressure=sum(x[3] for x in jobs if x[0] == t),
                                    completionMs=times, **percentiles)
        readback(t, f"reports/{phase}-r0.md", f"{t} report {phase} 0".encode())
    return result


def terminal(t):
    ticket = pc(t, "session.open", mode="terminal")
    assert ticket["protocol"] == "ninoid.session.v1" and ticket["path"] == "/api/compute/v1/session"
    addr = (home / "address").read_text().strip()
    assert addr.startswith("127.0.0.1:")
    return websocket.create_connection("wss://" + addr + ticket["path"],
            subprotocols=[ticket["protocol"], "ticket." + ticket["ticket"]], timeout=8,
            origin="https://" + addr, http_no_proxy=["127.0.0.1"],
            sslopt={"context": ssl.create_default_context(cafile=home / "cert.pem")})


def expect(ws, marker):
    buf = b""
    start = time.monotonic()
    while marker not in buf:
        assert len(buf) < 65536 and ms(start) < 15000
        out = ws.recv()
        assert isinstance(out, bytes) and out
        buf += out


def neighbor(groups):
    pc("north", "computer.hold")
    ws = terminal("north")
    try:
        expect(ws, b"work")
        # Fixed size buffer and wall time. Hashing runs only in the scoped test guest.
        ws.send_binary(b"""python3 -u -c 'import time,hashlib
data=bytes([43])*(96*1024*1024)
print(383*217)
end=time.monotonic()+15
while time.monotonic()<end: hashlib.sha256(data).digest()
print(213*201)'\r""".replace(b"\n", b"\r"))
        expect(ws, b"83111")
        # Measure sustained pressure separately from the simultaneous report burst.
        start = time.monotonic()
        before = sample(groups["north"])
        time.sleep(3)
        row = batch(groups, ("south",), "busy", 24)
        after = sample(groups["north"])
        duration = ms(start)
        cpu = round((after[0]-before[0])/duration)
        assert after[1] > before[1] and after[2] > 90*1048576 and 350 <= cpu <= 555
        row["neighbor"] = dict(cpuMilli=cpu, intervalMs=duration, endBytes=after[2],
                               throttledPeriods=after[1]-before[1])
        ws.settimeout(17)
        expect(ws, b"42813")
        # Reattach to the same shell before revoking the grant.
        ws.send_binary(b"export LOCAL_MARK=521; echo $((LOCAL_MARK+11))\r")
        expect(ws, b"532")
        ws.close()
        time.sleep(.5)
        ws = terminal("north")
        expect(ws, b"work")
        ws.send_binary(b"echo $((LOCAL_MARK+13))\r")
        expect(ws, b"534")
        start = time.monotonic()
        run("project", "revoke", "north", "work")
        assert http("north", {"op":"whoami"}, 403)["error"] == "denied"
        assert pc("north", "computer.get", 403)["error"] == "denied"
        ws.settimeout(6)
        try:
            while ws.recv():
                assert ms(start) < 6000
        except websocket.WebSocketConnectionClosedException:
            pass
        row["revocationToCloseMs"] = ms(start)
        until(lambda: not groups["north"].exists())
        readback("south", "same.txt", b"south")
        run("project", "issue", "north", "work", "--rotate", "--save", "north")
        return row
    finally:
        ws.close()


def restart(groups):
    """Lose the node transport with work already committed to the queue."""
    before = run("nodes", "list")["items"][0]["epoch"]
    requests = {t: dict(tool="report.create", key=NAME+"-restart",
                       input=dict(name="reports/once.md", text=t)) for t in TENANTS}
    queued = {}
    run("cluster", "pause")
    try:
        for t, task in requests.items():
            j = pc(t, "task.submit", **task)
            assert j["state"] == "queued"
            queued[t] = j["id"]
        pid, = verified_children()["node"]
        fd = os.pidfd_open(pid)
        try:
            assert [pid] == verified_children()["node"]
            start = time.monotonic()
            signal.pidfd_send_signal(fd, signal.SIGKILL)
        finally:
            os.close(fd)
        def reconnected():
            node = run("nodes", "list")["items"][0]
            return (node["epoch"] > before and node["online"] and
                    pid not in verified_children()["node"] and all(ready(t) for t in TENANTS))
        until(reconnected)
        reconnect = ms(start)
    finally:
        run("cluster", "resume")
    for t, task in requests.items():
        until(lambda: http(t, dict(op="task.get", id=queued[t]))["state"] == "succeeded")
        replay = pc(t, "task.submit", **task)
        assert replay["replayed"] and replay["id"] == queued[t]
        readback(t, "reports/once.md", t.encode())
        assert inspect(t) == groups[t]
    return dict(reconnectedMs=reconnect, bothReadBackMs=ms(start), replayed=len(queued))


def trial():
    guard()
    for t in TENANTS:
        assert pc(t, "computer.create", 403, runtime="runc")["error"] == "runtime_denied"
    start = time.monotonic()
    for t in TENANTS:
        pc(t, "computer.create", runtime="systrap", mem=224, cpu=500)
    until(lambda: all(ready(t) for t in TENANTS))
    online = ms(start)
    groups = {t: inspect(t) for t in TENANTS}
    assert groups["north"] != groups["south"]
    isolate()
    dual = batch(groups, TENANTS, "dual", 24)
    recovery = restart(groups)
    quiet = batch(groups, ("south",), "quiet", 24)
    for i in range(24):
        run("files", "remove", NAME, f"reports/quiet-r{i}.md", "--key", f"{NAME}-clear{i}",
            profile="south")
    busy = neighbor(groups)
    for t in TENANTS:
        run("computer", "delete", NAME, "--confirm", NAME, "--wait", profile=t)
    assert not status()["computers"] and not status()["placed"]
    assert all(not g.exists() for g in groups.values())
    return dict(onlineMs=online, restart=recovery, batches=[dual,quiet,busy])


if __name__ == "__main__":
    import platform
    import subprocess
    preflight = run("preflight", "--runtime", "systrap")
    version = subprocess.check_output(["runsc", "--version"], text=True).splitlines()[0]
    assert version.startswith("runsc version release-")
    assert preflight["selected"] == "systrap" and preflight["resourceChecks"]
    rows = []
    for i in range(3):
        NAME = "lab-" + secrets.token_hex(5)
        rows.append(trial())
    print(json.dumps(dict(test="shared-node", driver="native", runtime="systrap",
             hostCount=1, arch=platform.machine(), kernel=platform.release(),
             ramMiB=preflight["totalMiB"], cpus=preflight["cpu"], docker=preflight["docker"],
             runsc=version.split()[-1], cpuMilli=500, memoryMiB=224, pids=140,
             sameNameIsolated=True, receiptScoped=True, runcDenied=True,
             runscGuestVerified=True, cgroupVerified=True, privateFilesystem=True,
             networkNone=True, nonRoot=True, terminalReconnected=True, revocationClosed=True,
             queueReplayedOnce=True, sameGuests=True, cleaned=True, trials=rows), sort_keys=True))
