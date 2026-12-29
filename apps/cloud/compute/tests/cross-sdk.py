"""Read an actual task created by the TypeScript client, then write a response."""
import base64
import hashlib
import secrets
import os
import re
import ssl
import time
from pathlib import Path

from shadowob_sdk import NinoidCompute, ComputeError

home = Path(os.environ["NINOID_CLOUD_HOME"])
address = (home / "address").read_text().strip()
key = os.environ["NINOID_SDK_CASE"]
assert re.fullmatch(r"127\.0\.0\.1:\d+", address) and re.fullmatch(r"[a-f0-9]{12}", key)
pc = "sdk-" + key
ctx = ssl.create_default_context(cafile=home / "cert.pem")
with NinoidCompute("https://" + address, (home / "demo.token").read_text().strip(), context=ctx) as client:
    scope = client.whoami()
    assert scope["role"] == "project"
    assert client.budget()["project"] == scope["project"]
    options = client.computer_options()
    if os.environ.get("NINOID_TEST_DEVELOPMENT")=="1":
        dev = "sdkdev-"+key
        assert client.computer(dev)["state"]=="sleeping"
        client.computer(dev, "start")
        live=client.ready(dev)
        assert live["home"]=="local" and live["homeService"]["schedule"]=={
            "total":0,"enabled":0,"failed":0,"invalid":False,"next":None,"running":False}
        for _ in range(20):
            if client.computer(dev)["homeUsage"] is not None:
                break
            time.sleep(.3)
        assert client.computer(dev)["homeUsage"]["limitBytes"] is None
        client.request("computer.delete", computer=dev, confirm=dev)
        for _ in range(100):
            if client.computer(dev)["state"]=="deleted":
                break
            time.sleep(.1)
        assert client.computer(dev)["state"]=="deleted"
        print("Python resumed the TypeScript development computer and verified its schedule status")
    site = next(item for item in options["items"] if item["preset"] == "site")
    current = client.ready(pc)
    assert current["runtime"] == "runc"
    assert current["owner_mode"]
    pinned=client.picker(pc,"file.list")
    assert pinned["binding"]["computer"]==pc and pinned["recommended"] is None
    assert any(x["name"]==pc and x["held"] and not x["ready"] for x in pinned["targets"])
    try:
        client.plan_computer(pc,"website")
    except ComputeError as exc:
        assert exc.code=="human_control"
    else:
        raise AssertionError("a held binding must not fall back to another machine")
    assert current["autosave_seconds"]==300
    configured=client.set_autosave(pc,every_seconds=60,version=current["config_version"])
    assert configured["autosave_seconds"]==60 and configured["config_version"]==current["config_version"]+1
    assert current["preset"] == "site" and current["cpu"] == site["cpu"]
    offer=options["offer"]
    quote=client.quote("runc",preset=site["preset"],storage_mib=16,offer_version=offer["version"],region=offer["region"])
    assert quote["supported"] and quote["storageMiB"]==current["storage_mib"]==16
    assert current["id"] == client.create(pc, "runc", preset=site["preset"],storage_mib=16,
                                         offer_version=offer["version"],region=offer["region"])["id"]
    term = client.connect_session(pc, "terminal", columns=55, rows=18)
    try:
        term.send_binary(b"echo $((SDK_TEST+2))\r")
        stream = b""
        while b"7150" not in stream:
            part = term.recv()
            assert part and isinstance(part, bytes)
            stream += part
            assert len(stream) <= 65536
    finally:
        term.close()
    prior = client.computer(pc)
    checkpoint = client.save_and_wait(pc)
    assert checkpoint["workspace_state"] == "live"
    assert checkpoint["workspace_seq"] > prior["workspace_seq"]
    try:
        client.discard_session(pc, confirm=pc, expected=prior)
    except ComputeError as exc:
        assert exc.code == "stale_target" and exc.status == 409
    else:
        raise AssertionError("an older checkpoint cannot replace the saved session")
    assert client.computer(pc)["workspace_seq"] == checkpoint["workspace_seq"]
    assert client.release_and_wait(pc)["owner_mode"] is False
    proposal=client.plan_computer("approval-"+key,"website")
    assert proposal["action"]=="reuse" and proposal["computer"]==pc
    decision=client.approve_computer(proposal["context"], proposal["proposal"], confirm=pc)
    assert not decision["replayed"]
    client.unbind(proposal["context"],decision["binding"])
    target=client.select(pc,"file.list")
    assert target["computer"]==pc and target["reason"]=="bound"
    receipt=client.dispatch(pc,"file.list",key="route-"+key,computer=pc)
    assert receipt["replayed"] and receipt["selection"]["binding"]==target["binding"]
    assert any(row["id"]==target["binding"] and row["context"]==pc for row in client.bindings())
    client.unbind(pc,target["binding"])
    app, bot = "sdkapp-" + key, "sdkbot-" + key
    assert base64.b64decode(client.app_request(app)["data"]).decode() == "<h1>云端</h1>"
    token=secrets.token_hex(32)
    domain="app.example.test"
    grant=client.issue_endpoint("app",app,domain,hashlib.sha256(token.encode()).hexdigest(),ttl=180)
    assert any(x["host"]==domain and x["id"]==grant["id"] for x in client.list_endpoints())
    with NinoidCompute("https://"+address,token,context=ctx) as edge:
        try:
            assert base64.b64decode(edge.endpoint_fetch(domain,app)["data"]).decode()=="<h1>云端</h1>"
        finally:
            client.revoke_endpoint(grant["id"])
        try:
            edge.endpoint_fetch(domain,app)
        except ComputeError as exc:
            assert exc.status==403
        else:
            raise AssertionError("revoked grant was accepted")
    initial = client.hosted("app",app)["active"]
    assert initial and initial["origin"]["paths"]==["index.html"]
    assert initial["origin"]["snapshotId"]==client.snapshots(pc)[0]["id"]
    new = client.deploy("app", app, files={"index.html":"Second"}, entry="index.html",
                        runtime="runc", version=1, key="second")
    assert client.wait_for_release("app", app, new["version"])["state"] == "active"
    source = """import sys,json
for line in sys.stdin:
    event=json.loads(line)
    if event["type"]=="hello":
        print(json.dumps(dict(type="ready",protocol=1)),flush=True)
        continue
    n=event["state"].get("n",0)+1
    print(json.dumps(dict(id=event["id"],reply=f"{n} 次",state=dict(n=n))),flush=True)
"""
    assert client.run(pc,"file.put",key="bot-entry-" + key,data={"name":"actor.py","text":source})["state"]=="succeeded"
    bot_source = client.create_snapshot(pc,"bot")
    release = client.publish("bot", bot, entry="actor.py", computer=pc, snapshot_id=bot_source["id"],
                            runtime="runc", version=0, key="first")
    assert client.wait_for_release("bot", bot, release["version"])["state"] == "active"
    client.send_bot(bot, "one", "hi", key="hello")
    assert client.wait_for_bot(bot, "hello")["reply"] == "1 次"
    print("Python resumed the shell, updated the TS app and ran a bot")
    job = client.run(pc, "file.put", key="sdk-put-" + key, data={"text": "Ninoid 云电脑\n", "name": "story.txt"})
    assert job["replayed"] and job["state"] == "succeeded"
    received = client.run(pc, "file.get", key="sdk-get-" + key, data={"name": "story.txt"})
    assert base64.b64decode(received["result"]["data"]).decode() == "Ninoid 云电脑\n"
    try:
        client.run(pc, "file.list", key="sdk-put-" + key)
    except ComputeError as error:
        assert error.code == "conflict" and error.status == 409
    else:
        raise AssertionError("Expected a conflict")
    reply = client.run(pc, "file.put", key="sdk-reply-" + key, data={"name": "response.txt", "text": "已收到"})
    assert reply["state"] == "succeeded"
    expected = bytes(i%251 for i in range(131097))
    assert client.download_asset(pc, "blob") == expected
    uploaded = client.upload_asset(pc, "reply", bytes(i%151 for i in range(65537)))
    calculated = client.run(pc, "asset.digest", key="sdk-hash-"+key,
                            data={"asset": "reply", "sha256": uploaded["sha256"]})
    assert calculated["result"]["sha256"] == uploaded["sha256"]
    identity = client.computer(pc)
    item, = [row for row in client.artifacts(status="pending") if row["computer"] == identity["id"]]
    assert client.artifact(item["id"])["source"]["name"] == "frame.png"
    preview = client.download_artifact(item["id"], item["sha256"])
    assert preview.startswith(b"\xff\xd8\xff") and len(preview) == item["bytes"]
    approved = client.review_artifact(item["id"], item["sha256"], "approve")
    assert approved["version"] >= 1
    print("Python verified replay, collision, TS file and preview, accepted version")
