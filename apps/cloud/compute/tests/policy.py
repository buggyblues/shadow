"""Optimistic, atomic batch administration on an isolated single node."""
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import secrets

from native import run, http, project

name = "operator-" + secrets.token_hex(4)
assert run("cluster","status")["placed"] == 0


def export():
    return run("policy", "export")


def plan(doc, error=None):
    return run("policy", "plan", "-", error=error, stdin=json.dumps(doc).encode())


def apply(doc, review, error=None):
    return run("policy", "apply", "-", "--confirm", review["fingerprint"],
               error=error, stdin=json.dumps(doc).encode())


def tenant(doc):
    return next(t for t in doc["tenants"] if t["tenant"] == "local")


def demo(doc):
    return next(p for p in doc["projects"] if p["tenant"] == "local" and p["project"] == "demo")


original = export()
assert not any(k in json.dumps(original) for k in ("digest","password","credential","token"))
assert plan(original)["changes"] == []
assert http("demo", {"op":"policy.export"},403)["error"] == "denied"
bad = deepcopy(original)
bad["nodes"][0]["enabled"] = True
plan(bad, "invalid_policy")
plan(dict(original, clusterId="wrong"), "wrong_cluster")
plan(dict(original, projects=[demo(original)] * 2), "invalid_policy")
plan(dict(original, nodes=[{"node":name,"slots":1}]), "not_found")
target = deepcopy(original)
target["limit"] = 12
target["nodes"][0]["slots"] = 1
tenant(target).update(weight=3, reservedPending=4)
demo(target).update(active=1, pending=4)
assert http("demo", {"op":"policy.plan","policy":target},403)["error"] == "denied"
review = plan(target)
assert not review["applied"] and len(review["changes"]) == 4
assert export() == original
apply(dict(target,limit=15),review,"stale_policy")
run("cluster","limit","60")
apply(target,review,"stale_policy")
assert export() == dict(original,limit=60)
review = plan(target)
reply = apply(target,review)
assert reply["applied"] and reply["changes"] == review["changes"] and export() == target
assert not plan(target)["changes"]
apply(target,review,"stale_policy")
# Omitting scopes keeps them. Two administrators who reviewed the same base
# cannot independently overwrite each other's changes.
partial = dict(target, tenants=[], projects=[], nodes=[], limit=10)
intent = plan(partial)
assert len(intent["changes"]) == 1
payload = {"op":"policy.apply","policy":partial,"confirm":intent["fingerprint"]}
assert http("demo",payload,403)["error"] == "denied"


def attempt(_):
    # Each request has a private TLS connection. The helper asserts status.
    return http("admin",payload,(200,409))


with ThreadPoolExecutor(max_workers=2) as pool:
    both = list(pool.map(attempt,range(2)))
assert sum(bool(r.get("applied")) for r in both)==1
assert sum(r.get("error")=="stale_policy" for r in both)==1
assert export() == dict(target,limit=10)
apply(original,plan(original))
# A plan doesn't reserve free queue positions. Revalidate against live work.
project("computer","create",name,"--runtime","runc","--wait")
bad = deepcopy(original)
tenant(bad)["allowRunc"] = False
plan(bad, "incompatible_computers")
narrow = deepcopy(original)
narrow["limit"] = 1
tenant(narrow)["weight"] = 5
check = plan(narrow)
run("cluster","pause")
try:
    work = [project("task","run",name,"system.info","--key",name+str(i),"--detach") for i in range(2)]
    apply(narrow,check,"reservation_conflict")
    assert export() == original
finally:
    run("cluster","resume")
for job in work:
    assert project("task","wait",str(job["id"]))["state"]=="succeeded"
project("computer","delete",name,"--confirm",name,"--wait")
# New tenants inherit no project access. Send the increase before the decrease
# in the file to check ordering when a queue reservation is moved.
copy = dict(tenant(original),tenant=name,allowRunc=False,reservedPending=4)
round1 = deepcopy(original)
round1["limit"] = 4
round1["tenants"].insert(0,copy)
apply(round1,plan(round1))
round2 = deepcopy(round1)
round2["tenants"][0]["reservedPending"] = 0
tenant(round2)["reservedPending"] = 4
apply(round2,plan(round2))
assert run("cluster","status")["reservedQueue"]==4
assert run("project","list","--tenant",name)["items"]==[]
apply(original,plan(original))
run("tenant","disable",name)
assert tenant(export())==tenant(original) and demo(export())==demo(original)
print(json.dumps({"changes":len(review["changes"]), "noSecrets":True,"dryRunUnchanged":True,
                  "staleBaseDenied":True,"tamperDenied":True,"wrongClusterDenied":True,
                  "concurrentWinnerCount":1,"projectDenied":True,"scopesPreserved":True,
                  "reservationSwap":True,"queueRechecked":True,"credentialFreeTenant":True,
                  "restoredPolicy":True},sort_keys=True))
