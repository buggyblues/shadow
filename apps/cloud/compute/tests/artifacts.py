"""Review a real FFmpeg output on an isolated project. No external publish."""
import base64
import hashlib
import json
from pathlib import Path
import secrets
import tempfile

from native import http, project, run

key = "preview-" + secrets.token_hex(5)
pc = "render-" + key
profile = "worker-" + key
other = "review-" + key
img = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
env = project("computer","create",pc,"--runtime","runc","--wait")
assert "media.preview" in env["tools"]
manifest = project("assets","put",pc,"frame.png","-",stdin=img)
project("access","issue",pc,"renderer","--tools","media.preview","--save",profile)
run("project","issue","local",other,"--save",other)


def render(i):
    q = {"op": "task.submit", "computer": pc, "tool": "media.preview", "key": key+str(i),
         "input": {"asset":"frame.png","sha256":manifest["sha256"]}}
    assert http(profile, dict(q, input={"asset":"frame.png","sha256":"a"*64}),400)["error"]=="asset_unavailable"
    submitted = http(profile, q)
    job = project("task", "wait", str(submitted["id"]))
    assert job["state"] == "succeeded" and "data" not in job["result"]
    assert http(profile,q)["id"]==job["id"] and http(profile,q)["replayed"]
    item = project("artifacts","get",str(job["result"]["artifact"]))
    assert item["job"]==job["id"] and item["attempt"]==job["dispatch"]
    assert item["generation"]==env["generation"] and item["source"]["id"]==manifest["id"]
    assert item["source"]["sha256"]==manifest["sha256"] and item["status"]=="pending"
    assert item["image"].startswith("sha256:") and item["tool_version"].startswith("ffmpeg ")
    assert "data" not in item and "content" not in item
    return item


ok, deny, abandoned = [render(i) for i in (1,2,3)]
review = {"op":"artifact.approve","id":ok["id"],"sha256":ok["sha256"]}
assert http(profile,review,403)["error"]=="denied"
assert http("admin",review,403)["error"]=="denied"
assert http(other,review,404)["error"]=="not_found"
assert http("demo",dict(review,sha256="1"*64),400)["error"]=="checksum_mismatch"
assert http(profile,{"op":"artifact.list"},403)["error"]=="denied"
assert http(other,{"op":"artifact.list"})["items"]==[]
assert len([item for item in project("artifacts","list","--status","pending")["items"] if item["computer"]==env["id"]])==3
first = project("artifacts","approve",str(ok["id"]),"--sha256",ok["sha256"])
assert first["version"]>=1 and first["status"]=="approved"
assert http("demo",review)["replayed"]
assert http("demo",dict(review,op="artifact.reject"),409)["error"]=="conflict"
rejected = project("artifacts","reject",str(deny["id"]),"--sha256",deny["sha256"])
assert rejected["status"]=="rejected"
assert http("demo",dict(review,op="artifact.read",id=deny["id"],sha256=deny["sha256"]),409)["error"]=="deleted"
project("assets","delete",pc,"frame.png","--confirm","frame.png")
project("computer","delete",pc,"--confirm",pc,"--wait")
assert project("artifacts","get",str(abandoned["id"]))["status"]=="rejected"
with tempfile.TemporaryDirectory() as tmp:
    dst = Path(tmp)/"preview.jpg"
    receipt = project("artifacts","download",str(ok["id"]),str(dst),"--sha256",ok["sha256"])
    assert "data" not in receipt and receipt["version"]==first["version"]
    preview = dst.read_bytes()
    assert preview.startswith(b"\xff\xd8\xff") and hashlib.sha256(preview).hexdigest()==ok["sha256"]
    assert dst.stat().st_mode & 0o077 == 0
assert http("demo",dict(review,op="artifact.remove",confirm=0),400)["error"]=="confirmation_required"
removed = project("artifacts","remove",str(ok["id"]),"--sha256",ok["sha256"],"--confirm",str(ok["id"]))
assert removed["status"]=="removed" and removed["version"]==first["version"]
assert http("demo",dict(review,op="artifact.read"),409)["error"]=="deleted"
run("project","revoke","local",other)
print(json.dumps({"sourceVerified":True,"versionedOutput":True,"previewBytes":len(preview),
                  "tool":ok["tool_version"],"delegatedApprovalDenied":True,"wrongDigestDenied":True,
                  "otherProjectDenied":True,"adminApprovalDenied":True,"approvalReplayed":True,
                  "approvedSurvivesDeletion":True,"rejectedContentPurged":True,
                  "unapprovedCleared":True,"explicitRemoval":True},sort_keys=True))
