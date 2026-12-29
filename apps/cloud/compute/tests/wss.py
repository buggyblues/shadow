"""Exercise a long-lived WSS client across access changes, with real expiry."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import time

from websockets.sync.client import connect

home = Path(os.environ["NINOID_CLOUD_HOME"])
assert os.environ.get("NINOID_TEST_DISPOSABLE") == "1"
read = lambda path: (home / path).read_text().strip()
address = read("address")
assert re.fullmatch(r"127\.0\.0\.1:\d+", address)
url = "wss://" + address + "/api/compute/v1/connect"
ctx = ssl.create_default_context(cafile=home / "cert.pem")
admin, parent = read("admin.token"), read("demo.token")
pc = os.environ.get("NINOID_TEST_PC", "alpha")


def rpc(socket, token, op, **options):
    socket.send(json.dumps({"op": op, **options, "token": token}))
    return json.loads(socket.recv(timeout=10))


def issue(socket):
    child = secrets.token_hex(32)
    name = secrets.token_hex(8)
    digest = hashlib.sha256(child.encode()).hexdigest()
    v = rpc(socket, parent, "access.issue", computer=pc, digest=digest, access=name, ttl=60,
            tools=["project.digest"])
    assert v["ok"] and v["tools"] == ["project.digest"]
    return child, name


with connect(url, ssl=ctx, proxy=None) as control, connect(url, ssl=ctx, proxy=None) as peer:
    cluster = rpc(control, admin, "cluster.status")
    assert not cluster["paused"] and not cluster["queued"] and not cluster["running"]
    child, name = issue(control)
    assert rpc(peer, child, "whoami")["access"] == name
    assert rpc(control, parent, "access.revoke", computer=pc, access=name)["ok"]
    assert rpc(peer, child, "whoami")["error"] == "denied"
    child, name = issue(control)
    assert rpc(peer, child, "whoami")["access"] == name
    start = time.monotonic()
    assert rpc(control, admin, "cluster.configure", paused=True)["ok"]
    try:
        job = rpc(peer, child, "task.submit", computer=pc, key=name, tool="project.digest")
        assert job["state"] == "queued"
        polls = 0
        while True:
            time.sleep(max(.05, min(4.0, 59 - (time.monotonic()-start))))
            polls += 1
            state = rpc(peer, child, "whoami")
            if state.get("error") == "denied":
                break
            assert time.monotonic()-start < 70
            if time.monotonic()-start<55:
                assert rpc(control, parent, "task.get", id=job["id"])["state"] in ("queued", "cancelled")
        elapsed = round((time.monotonic()-start)*1000)
        for _ in range(20):
            row = rpc(control, parent, "task.get", id=job["id"])
            if row["state"] == "cancelled":
                break
            time.sleep(.1)
        assert row["issue"] == "access.expired" and row["dispatch"] is None
        assert rpc(control, parent, "computer.get", computer=pc)["online"]
        print(json.dumps({"revokedOnSameConnection": True, "expiredOnSameConnection": True,
                          "ttlSeconds": 60, "observedExpiryMs": elapsed, "cancelledBeforeDispatch": True}))
    finally:
        assert rpc(control, admin, "cluster.configure", paused=False)["ok"]
