import json

import httpx
import pytest

from shadowob_sdk import ComputeError, NinoidCompute

TOKEN = "c" * 64
ORIGIN = "https://compute.example.test"


def test_secure_origin():
    for url in ("http://localhost", "https://bad@origin", "https://host/q", "https://host?token=bad"):
        with pytest.raises(ValueError):
            NinoidCompute(url, TOKEN)


def test_preserve_payload_on_retry_and_stop_on_unknown():
    calls = []

    def request(r):
        assert str(r.url) == ORIGIN + "/api/compute/v1/request"
        assert r.headers["Authorization"] == "Bearer " + TOKEN
        assert TOKEN.encode() not in r.content
        calls.append(json.loads(r.content))
        if len(calls) == 1:
            return httpx.Response(429, json={"error": "tenant_full", "retryAfterMs": 1})
        return httpx.Response(200, json={"id": 7, "state": "queued" if len(calls) == 2 else "unknown"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        assert client.run("one", "file.list", key="once", retries=1)["state"] == "unknown"
        assert calls[0] == calls[1]
        assert calls[2:] == [{"op": "task.get", "id": 7}]


def test_refuse_redirects():
    def request(_):
        return httpx.Response(307, headers={"Location": "https://elsewhere.example.test"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        with pytest.raises(ComputeError, match="redirect"):
            client.whoami()


def test_spending_scope():
    seen = []

    def request(r):
        seen.append(json.loads(r.content))
        return httpx.Response(200, json={"ok": True})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        client.budget()
        client.budget("one", project="demo")
        client.set_budget("one", project="demo", version=2, currency="CNY", limit_micros=0)
        with pytest.raises(ValueError):
            client.set_budget("one", version=2, currency="CNY", limit_micros=2**53)
        with pytest.raises(ValueError):
            client.clear_budget("one", project="demo", version=3, confirm="one")
        client.clear_budget("one", project="demo", version=3, confirm="demo")
    assert seen == [
        dict(op="budget.get"),
        dict(op="budget.get", tenant="one", project="demo"),
        dict(op="budget.set", tenant="one", project="demo", version=2, currency="CNY", limitMicros=0),
        dict(op="budget.clear", tenant="one", project="demo", version=3, confirm="demo"),
    ]


def test_admin_policy_and_generation():
    calls = []

    def request(r):
        calls.append(json.loads(r.content))
        return httpx.Response(200, json={"ok": True, "items": [{"id": 101, "generation": 7, "node": "vm1"}]})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        client.put_tenant("studio", pending=8, reserved_pending=2)
        pc = client.fleet(node="vm1", kind="computer", after=100)[0]
        with pytest.raises(ValueError):
            client.sleep_idle(pc, confirm=102)
        client.sleep_idle(pc, confirm=101)
        with pytest.raises(ValueError):
            client.move_idle(pc, "vm1", confirm=101)
        with pytest.raises(ValueError):
            client.move_idle(pc, "vm2", confirm=102)
        client.move_idle(pc, "vm2", confirm=101)
        pending = dict(pc, node=None, movingTo="vm2", state="pending")
        with pytest.raises(ValueError):
            client.replan_move(dict(pending, node="vm1"), "vm3", confirm=101)
        with pytest.raises(ValueError):
            client.replan_move(pending, "vm2", confirm=101)
        client.replan_move(pending, "vm3", confirm=101)
    assert calls[0]["reservedPending"] == 2
    assert calls[1]["after"] == 100 and calls[1]["kind"] == "computer"
    assert calls[2] == {"op": "fleet.sleep", "node": "vm1", "id": 101, "generation": 7, "confirm": 101}
    assert calls[3] == {"op": "fleet.move", "node": "vm1", "id": 101, "generation": 7,
                        "destination": "vm2", "confirm": 101}
    assert calls[4] == {"op": "fleet.replan", "node": "vm2", "id": 101, "generation": 7,
                        "destination": "vm3", "confirm": 101}


def test_invalid_resume_and_corrupt_download():
    def request(r):
        q = json.loads(r.content)
        if q["op"] == "asset.begin":
            return httpx.Response(200, json={"id": 1, "received": 1, "sha256": q["sha256"], "bytes": 3})
        if q["op"] == "asset.status":
            return httpx.Response(200, json={"id": 1, "bytes": 3, "complete": True, "sha256": "0"*64})
        assert q["op"] == "asset.read"
        return httpx.Response(200, json={"offset": 0, "data": "YWJj", "sha256": "0"*64})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        with pytest.raises(ComputeError, match="invalid_offset"):
            client.upload_asset("pc", "v", b"abc")
        with pytest.raises(ComputeError, match="checksum_mismatch"):
            client.download_asset("pc", "v")


def test_review_binds_id_and_checksum():
    calls = []
    digest = "0" * 64

    def request(r):
        q = json.loads(r.content)
        calls.append(q)
        if q["op"] == "artifact.read":
            return httpx.Response(200, json={"id": 8, "bytes": 3, "sha256": digest,
                                              "content_type": "image/jpeg", "data": "YWJj"})
        return httpx.Response(200, json={"id": 8, "version": 1, "status": "approved"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        with pytest.raises(ComputeError, match="checksum_mismatch"):
            client.download_artifact(8, digest)
        with pytest.raises(ValueError):
            client.remove_artifact(8, digest, confirm=9)
        assert client.review_artifact(8, digest, "approve")["version"] == 1
        client.remove_artifact(8, digest, confirm=8)
    assert calls == [
        {"op": "artifact.read", "id": 8, "sha256": digest},
        {"op": "artifact.approve", "id": 8, "sha256": digest},
        {"op": "artifact.remove", "id": 8, "sha256": digest, "confirm": 8},
    ]


def test_policy_review_and_scope():
    calls = []
    policy = {"version": 1, "cluster": "dev", "clusterId": "unique", "limit": 64,
              "tenants": [], "projects": [], "nodes": []}
    fingerprint = "a" * 64

    def request(r):
        q = json.loads(r.content)
        calls.append(q)
        if q["op"] == "policy.export":
            return httpx.Response(200, json=policy)
        return httpx.Response(200, json={"fingerprint": fingerprint, "applied": q["op"] == "policy.apply"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        doc = client.export_policy()
        plan = client.plan_policy(doc)
        assert not plan["applied"]
        with pytest.raises(ValueError):
            client.apply_policy(doc, confirm="yes")
        assert client.apply_policy(doc, confirm=plan["fingerprint"])["applied"]
        client.usage(tenant="t", project="p", kind="app", hourly_price="0.25")
    assert calls == [
        {"op": "policy.export"}, {"op": "policy.plan", "policy": policy},
        {"op": "policy.apply", "policy": policy, "confirm": fingerprint},
        {"op": "usage", "tenant": "t", "project": "p", "kind":"app", "hourlyPrice": "0.25"},
    ]


def test_session_url_and_revision_guard():
    calls = []

    def request(r):
        q = json.loads(r.content)
        calls.append(q)
        if q["op"] == "session.open":
            return httpx.Response(200, json={"path": "//other.test/stream", "ticket": "d"*64,
                                            "protocol": "ninoid.session.v1"})
        if q["op"] == "session.save":
            return httpx.Response(200, json={"workspace_seq": 4, "workspace_state": "checkpoint",
                                            "state": "ready", "online": True, "issue": None})
        return httpx.Response(200, json={"workspace_seq": 5, "workspace_state": "live"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        with pytest.raises(ComputeError, match="invalid_session"):
            client.connect_session("work", "terminal", rows=20, columns=48)
        with pytest.raises(ComputeError, match="stale_target"):
            client.save_and_wait("work")
        client.discard_session("work", confirm="work", expected={
            "id": 7, "generation": 2, "workspace_seq": 4, "name": "work", "tools": ["file.list"]})
    assert calls[0] == {"op": "session.open", "computer": "work", "mode": "terminal", "rows": 20, "columns": 48}
    assert [q["op"] for q in calls] == ["session.open", "session.save", "computer.get", "session.discard"]
    assert calls[-1] == {"op": "session.discard", "computer": "work", "confirm": "work",
                         "ifMatch": {"id": 7, "generation": 2, "workspace_seq": 4}}


def test_read_release_and_wait_for_turn():
    calls = []

    def request(r):
        q = json.loads(r.content)
        calls.append(q)
        if q["op"] == "app.deploy":
            return httpx.Response(200, json={"state": "candidate", "version": 2})
        if q["op"] == "app.logs":
            return httpx.Response(200, json={"state": "failed", "version": 2, "logs": "diagnostic"})
        if q["op"] == "bot.receipt":
            return httpx.Response(200, json={"state": "succeeded", "reply": "done"})
        return httpx.Response(200, json={"state": "queued", "key": q["key"]})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        deploy = {"entry": "index.html", "files": {"index.html": "Welcome"}, "version": 1, "key": "second"}
        v = client.deploy("app", "garden", **deploy)
        assert client.wait_for_release("app", "garden", v["version"]) == {"version": 2, "state": "failed"}
        accepted = client.send_bot("worker", "one", "hi", key="e1")
        assert client.wait_for_bot("worker", accepted["key"])["reply"] == "done"
    assert calls == [
        {"op": "app.deploy", "name": "garden", **deploy},
        {"op": "app.logs", "version": 2, "name": "garden"},
        {"op": "bot.send", "session": "one", "name": "worker", "text": "hi", "key": "e1"},
        {"op": "bot.receipt", "name": "worker", "key": "e1"},
    ]


def test_publish_from_selected_paths():
    snapshot = {"id":"ab12cd00-9777-47a8-8877-0f5a2d26976e","name":"v1",
                "paths":["index.html","site.css","private"],"revision":2}
    calls = []

    def request(r):
        q = json.loads(r.content)
        calls.append(q)
        if q["op"] == "snapshot.create":
            return httpx.Response(200, json={"snapshot": snapshot})
        if q["op"] == "snapshot.list":
            return httpx.Response(200, json={"items": [snapshot]})
        return httpx.Response(200, json={"version": 1, "state":"candidate"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        pin = client.create_snapshot("edit", "v1")
        assert client.snapshots("edit") == [pin]
        result = client.publish("app", "garden", computer="edit", snapshot_id=pin["id"],
                                entry="index.html", include=["site.css"], version=0, key="initial")
        assert result["version"] == 1
    assert calls == [
        {"op":"snapshot.create","computer":"edit","snapshot":"v1"},
        {"op":"snapshot.list","computer":"edit"},
        {"op":"app.publish","name":"garden","computer":"edit","snapshotId":snapshot["id"],
         "entry":"index.html","include":["site.css"],"version":0,"key":"initial"},
    ]


def test_computer_presets():
    requests = []

    def request(r):
        q = json.loads(r.content)
        requests.append(q)
        if q["op"] == "computer.options":
            return httpx.Response(200, json={"remaining": 1, "paused": False, "items": [
                {"preset": "site", "cpu": 500, "mem": 256, "requires": ["static", "terminal"],
                 "initialFiles": ["index.html"], "choices": [{"runtime": "runc", "free": True}]}
            ]})
        return httpx.Response(200, json={"id": 7, "preset": "site", "cpu": 500, "mem": 256})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        site = client.computer_options()["items"][0]
        client.set_offer(region="private-vm",version=3,rates=None)
        client.quote("runc",preset="site",storage_mib=16,offer_version=4,region="private-vm")
        pc = client.create("edit", site["choices"][0]["runtime"], preset=site["preset"],storage_mib=16,offer_version=4,region="private-vm")
        assert pc["mem"] == 256
        client.set_autosave("edit", every_seconds=30, version=1)
    assert requests == [
        {"op": "computer.options"},
        {"op":"cluster.offer","version":3,"region":"private-vm","rates":None},
        {"op":"computer.quote","runtime":"runc","preset":"site","storageMiB":16,"offerVersion":4,"region":"private-vm"},
        {"op": "computer.create", "computer": "edit", "runtime": "runc", "preset": "site",
         "storageMiB":16, "offerVersion":4,"region":"private-vm"},
        {"op":"computer.autosave","computer":"edit","everySeconds":30,"version":1},
    ]


def test_observe_accepted_dispatch():
    calls = []

    def request(r):
        calls.append(json.loads(r.content))
        return httpx.Response(200, json={"id": 7, "state": "queued"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(request)) as client:
        result = client.dispatch("sales", "input.read", key="day", data={"name": "inputs/sales.csv"},
                                 wait_ms=5000, observe_ms=950)
        assert result["id"] == 7
        assert calls == [{"op": "task.dispatch", "context": "sales", "tool": "input.read", "key": "day",
                          "input": {"name": "inputs/sales.csv"}, "waitMs": 5000, "observeMs": 950}]


def test_review_explicit_provisioning_cost():
    calls = []

    def handle(request):
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"context":"work","proposal":"f"*32,"computer":"linux-9",
                                       "action":"create","monthlyMicros":250,"currency":"EUR"})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(handle)) as client:
        offer=client.plan_computer("work","python")
        assert calls==[{"op":"computer.plan","context":"work","purpose":"python"}]
        with pytest.raises(ValueError):
            client.approve_computer("work",offer["proposal"],confirm=offer["computer"],currency="EUR")
        client.approve_computer("work",offer["proposal"],confirm=offer["computer"],currency="EUR",max_monthly_micros=300)
        assert calls[1]=={"op":"computer.approve","context":"work","confirm":"linux-9","proposal":"f"*32,
                          "currency":"EUR","maxMonthlyMicros":300}


def test_endpoint_operations():
    sent = []

    def handle(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={"ok":True,"items":[],"id":1})

    with NinoidCompute(ORIGIN, TOKEN, transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(ValueError):
            client.issue_endpoint("bot","note","bot.example.test","a"*64,allow_write=True)
        with pytest.raises(ValueError):
            client.endpoint_event("bot.example.test","note","new","hello",key="first",observe_ms=1600)
        client.issue_endpoint("app","garden","site.example.test","b"*64,ttl=600)
        assert not client.list_endpoints()
        client.endpoint_fetch("site.example.test","garden","/news")
        client.endpoint_event("bot.example.test","note","new","hello",key="first",observe_ms=1250)
        client.revoke_endpoint(1)
    assert [q["op"] for q in sent]==["endpoint.issue","endpoint.list","endpoint.fetch","endpoint.event","endpoint.revoke"]
    assert sent[0]["allowWrite"] is False and sent[0]["digest"]=="b"*64
    assert sent[2]["path"]=="/news" and sent[3]["observeMs"]==1250 and sent[3]["key"]=="first"
