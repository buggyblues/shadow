"""8 MiB upload, database restart, duplicate chunks, isolation, WSS delivery."""
import base64
import hashlib
import json
from pathlib import Path
import secrets
import tempfile
import time

from native import checked, docker, http, instance, project, run, until

suffix = secrets.token_hex(6)
name = "object-" + suffix
pc = "asset-" + suffix
other = "other-" + suffix
chunk = 65536
payload = secrets.token_bytes(8 * 1024 * 1024)
digest = lambda b: hashlib.sha256(b).hexdigest()
checksum = digest(payload)
report = {}
project("computer", "create", pc, "--runtime", "runc", "--wait")
project("computer", "create", other, "--runtime", "runc", "--wait")
tools = project("computer", "get", pc)["tools"]
assert "asset.digest" in tools and "media.thumbnail" in tools and "agent.verify" not in tools
project("task", "run", pc, "agent.verify", "--key", "blocked-"+suffix, error="tool_unavailable")
report["missingToolRefused"] = True
manifest = {"computer": pc, "asset": name}
begin = dict(manifest, op="asset.begin", bytes=len(payload), sha256=checksum)
assert http("demo", dict(begin, bytes=len(payload)+1), 400)["error"] == "invalid_asset"
upload = http("demo", begin)["id"]
assert http("demo", dict(begin, sha256="0"*64), 409)["error"] == "conflict"
assert http("demo", dict(manifest, op="asset.status", computer=other), 404)["error"] == "not_found"


def part(i):
    block = payload[i*chunk:(i+1)*chunk]
    return dict(manifest, op="asset.part", upload=upload, offset=i*chunk,
                data=base64.b64encode(block).decode(), sha256=digest(block))


assert http("demo", part(1), 400)["error"] == "offset_mismatch"
assert http("demo", dict(part(0), sha256="0"*64), 400)["error"] == "checksum_mismatch"
assert http("demo", part(0))["received"] == chunk
assert http("demo", part(0))["replayed"]
assert http("demo", part(1))["received"] == 2*chunk
assert http("demo", dict(manifest, op="asset.finish", upload=upload), 400)["error"] == "incomplete"
old_epoch = run("nodes", "list")["items"][0]["epoch"]
docker("restart", "-t", "5", checked(instance+"-db")["Id"])
until(lambda: run("doctor",recovering=True)["nodes"][0]["epoch"] > old_epoch and project("computer", "get", pc)["online"])
assert http("demo", begin)["received"] == 131072
with tempfile.TemporaryDirectory() as scratch:
    local = Path(scratch) / "file"
    local.write_bytes(payload)
    start = time.monotonic()
    result = project("assets", "put", pc, name, str(local))
    assert result["complete"] and result["resumedFrom"] == 131072
    report["resumeMs"] = round((time.monotonic()-start)*1000)
    assert project("assets", "put", pc, name, str(local))["resumedFrom"] == len(payload)
    start = time.monotonic()
    project("assets", "get", pc, name, str(local)+".verified")
    assert Path(str(local)+".verified").read_bytes() == payload
    report["downloadMs"] = round((time.monotonic()-start)*1000)

task = {"op": "task.submit", "computer": pc, "tool": "asset.digest",
        "key": suffix, "input": {"asset": name, "sha256": checksum}}
assert http("demo", dict(task, computer=other), 400)["error"] == "asset_unavailable"
run("cluster", "pause")
try:
    item = http("demo", task)
    assert item["state"] == "queued"
    assert http("demo", dict(manifest, op="asset.delete", upload=upload, confirm=name), 409)["error"] == "busy"
finally:
    run("cluster", "resume")
job = project("task", "wait", str(item["id"]))
assert job["result"] == {"bytes": len(payload), "sha256": checksum}
report["guestRunMs"] = job["runMs"]
report["guestPeakBytes"] = job["peak_bytes"]
assert http("demo", task)["replayed"]
png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
project("assets", "put", pc, "source.png", "-", stdin=png)
preview = project("task", "run", pc, "media.thumbnail", "--input", "-", "--key", "preview-"+suffix,
                  stdin=json.dumps({"asset":"source.png","sha256":digest(png)}).encode())
assert base64.b64decode(preview["result"]["data"]).startswith(b"\xff\xd8")
project("assets", "delete", pc, name, "--confirm", name)
assert http("demo", dict(manifest, op="asset.status"), 404)["error"] == "not_found"
for machine in (pc, other):
    project("computer", "delete", machine, "--confirm", machine, "--wait")
report.update(resumedFrom=2*chunk, bytes=len(payload), chunks=128, chunkReplay=True,
              invalidDigestRejected=True, guestVerified=True, sameJobReplay=True, thumbnail=True,
              crossComputerDenied=True, deletionBlockedWhileQueued=True, generationRecovered=True)
print(json.dumps(report, sort_keys=True))
