"""Single VM CLI/HTTPS regression. Only use in a disposable development home."""
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

home = Path(os.environ["NINOID_CLOUD_HOME"])
root = Path(__file__).resolve().parents[1]
instance = (home / "instance").read_text().strip()
if not (home / "test-only").is_file() or (home / "test-only").read_text().strip() != instance:
    raise SystemExit("A disposable home with an explicit test-only marker is required")
if json.loads((home / "node.json").read_text())["driver"] != "native":
    raise SystemExit("Expected the default driver")


def run(*args, profile="admin", error=None, stdin=None, recovering=False):
    result = subprocess.run([root / "cloud", "--json", "-p", profile, *args], input=stdin,
                            capture_output=True, timeout=50)
    if not result.stdout:
        raise RuntimeError(f"CLI unavailable ({result.returncode})")
    body = json.loads(result.stdout)
    if recovering and args == ("doctor",) and body.get("error") in ("unhealthy", "unavailable"):
        raise RuntimeError("control plane recovering")
    assert body.get("error") == error and result.returncode == (2 if error else 0), (args[:2], body.get("error"), body.get("state"))
    return body


def project(*args, **kwargs):
    return run(*args, profile="demo", **kwargs)


def http(profile, payload, expected=200, extra=None):
    address = (home / "address").read_text().strip()
    cert = ssl.create_default_context(cafile=home / "cert.pem")
    headers = {"Content-Type": "application/json"}
    if profile:
        headers["Authorization"] = "Bearer " + (home / (profile + ".token")).read_text().strip()
    headers.update(extra or {})
    req = urllib.request.Request(f"https://{address}/api/compute/v1/request",
                                 json.dumps(payload).encode(), headers)
    try:
        response = urllib.request.urlopen(req, context=cert, timeout=6)
    except urllib.error.HTTPError as err:
        response = err
    with response:
        assert response.status in (expected if isinstance(expected,tuple) else (expected,)), (response.status, expected, payload["op"])
        assert response.headers["cache-control"] == "no-store"
        obj = json.load(response)
        if obj.get("retryAfterMs"):
            assert int(response.headers["retry-after"]) >= 1
        return obj


def until(f, timeout=25):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        try:
            if value := f():
                return value
        except RuntimeError:
            pass
        time.sleep(0.1)
    raise TimeoutError("deadline exceeded")


def wait_for_empty_cluster():
    """Stop prevents new work before Node Manager acknowledges removal."""
    def empty():
        status = run("cluster", "status")
        return status["placed"] == 0 and status["pendingRemoval"] == 0

    until(empty)


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=25).strip()


def checked(name, env=None):
    info = json.loads(docker("inspect", "--type", "container", name))[0]
    labels = info["Config"]["Labels"]
    assert labels["ninoid.compute"] == instance and info["Name"] == "/" + name
    if env:
        assert labels["ninoid.env"] == env and labels["ninoid.node"] == "vm1"
    else:
        assert name == instance + "-db"
    return info


def exercise():
    suffix = secrets.token_hex(5)
    name = "native-" + suffix
    report = {"test": "native", "driver": "native", "runtime": "runc"}
    assert run("doctor")["nodes"][0]["driver"] == "native"
    address = (home / "address").read_text().strip()
    with urllib.request.urlopen("https://" + address + "/api/compute/v1/openapi.json",
                                context=ssl.create_default_context(cafile=home / "cert.pem"), timeout=10) as response:
        contract = json.load(response)
    assert contract == run("schema")
    assert contract["components"]["schemas"]["Request_task_submit"] == run("schema", "task.submit")
    report["schemaOperations"] = len(contract["components"]["schemas"]["Request"]["discriminator"]["mapping"])
    assert http("demo", {"op": "whoami"})["role"] == "project"
    for profile, op in [(None, "whoami"), ("demo", "node.list"), ("node", "whoami"),
                        ("admin", "computer.list"), ("demo", "cluster.configure")]:
        assert http(profile, {"op": op}, 403)["error"] == "denied"
    assert http("demo", {"op": "whoami"}, 403, {"Origin": "https://unrelated.invalid"})["error"] == "denied"
    http("demo", {"op": "computer.create", "computer": name, "runtime": "systrap"}, 503)
    report.update(authorization=True, noRuntimeFallback=True)
    c = project("computer", "create", name, "--runtime", "runc", "--wait")
    env = f'c{c["id"]}-g{c["generation"]}'
    host = f"{instance}-vm1-{env}"
    detail = checked(host, env)
    cfg = detail["HostConfig"]
    assert cfg["NanoCpus"] == 500000000 and cfg["PidsLimit"] == 140
    assert cfg["Memory"] == cfg["MemorySwap"] == 144*1024*1024
    assert cfg["ReadonlyRootfs"] and not cfg["Privileged"] and cfg["NetworkMode"] == "none"
    assert detail["Config"]["User"] == "1000:1000" and cfg["Runtime"] == "runc"
    bad = {"op":"task.submit","computer":name,"key":suffix+"-bad","tool":"file.put"}
    for data in ({"text":"value","data":None},{"text":"value","data":"YQ=="},{"data":False}):
        assert http("demo", dict(bad, input={"name":"ambiguous", **data}), 400)["error"] == "invalid_input"
    report["ambiguousFileRejected"] = True
    info = project("task", "run", name, "system.info", "--key", suffix)["result"]
    assert info["cap"] == "0000000000000000" and info["uid"] == "1000" and info["noNewPrivs"] == "1" and not info["hasDocker"]
    report.update(uid=1000, network="none", readOnly=True, memory=cfg["Memory"],
                  cpuMilli=500, effectiveCaps=0, noNewPrivileges=True)
    with tempfile.TemporaryDirectory() as scratch:
        file = Path(scratch) / "downloaded"
        data = secrets.token_bytes(96 * 1024)
        receipt = project("files", "put", name, "sample/data", "-", "--key", "put-" + suffix, stdin=data)
        assert receipt["result"]["sha256"] == hashlib.sha256(data).hexdigest()
        assert project("files", "put", name, "sample/data", "-", "--key", "put-" + suffix, stdin=data)["id"] == receipt["id"]
        project("snapshot", "create", name, "clean")
        project("files", "remove", name, "sample/data", "--key", "rm-" + suffix)
        assert not project("files", "list", name)["result"]
        project("computer", "sleep", name, "--wait")
        project("snapshot", "restore", name, "clean", "--confirm", "clean")
        c = project("computer", "start", name, "--wait")
        project("files", "get", name, "sample/data", str(file))
        assert file.read_bytes() == data and file.stat().st_mode & 0o077 == 0
        report.update(fileRoundtripBytes=len(data), snapshotRestore=True, replay=True)
    # PNG input is local, synthetic and contains no external references.
    png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    project("files", "put", name, "dot.png", "-", "--key", "img-" + suffix, stdin=base64.b64decode(png))
    pic = project("task", "run", name, "media.thumbnail", "--input", "-", "--key", "thumb-" + suffix, stdin=b'{"name":"dot.png"}')
    assert base64.b64decode(pic["result"]["data"]).startswith(b"\xff\xd8")
    report["thumbnail"] = True
    # Pause dispatch, keep job identity through a restart of this test database only.
    run("cluster", "pause")
    q = {"op": "task.submit", "computer": name, "tool": "project.digest", "key": "restart-" + suffix}
    job = http("demo", q)
    assert job["state"] == "queued"
    before = run("nodes", "list")["items"][0]["epoch"]
    db = checked(instance + "-db")
    start = time.monotonic()
    docker("restart", "-t", "5", db["Id"])
    until(lambda: run("doctor",recovering=True)["nodes"][0]["epoch"] > before and project("computer", "get", name)["online"])
    report["databaseRestartMs"] = round(1000*(time.monotonic()-start))
    assert http("demo", q)["id"] == job["id"]
    run("cluster", "resume")
    final = project("task", "wait", str(job["id"]))
    assert final["state"] == "succeeded" and http("demo", q)["replayed"]
    # A disappeared instance cannot be silently replaced while a receipt is uncertain.
    env = f'c{c["id"]}-g{c["generation"]}'
    target = checked(f"{instance}-vm1-{env}", env)
    start = time.monotonic()
    docker("kill", target["Id"])
    until(lambda: project("computer", "get", name)["state"] == "failed")
    report["lostGuestDetectedMs"] = round(1000*(time.monotonic()-start))
    project("computer", "start", name, error="reconcile_first")
    project("computer", "stop", name, "--wait")
    recovered = project("computer", "start", name, "--wait")
    assert recovered["generation"] == c["generation"] + 1
    assert "sample/data" in project("files", "list", name)["result"]
    report["guestRecovered"] = True
    project("computer", "delete", name, "--confirm", name, "--wait")
    assert run("cluster", "status")["placed"] == 0
    print(json.dumps(report, sort_keys=True))


if __name__ == "__main__":
    exercise()
