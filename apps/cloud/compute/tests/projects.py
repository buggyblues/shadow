"""Two projects on one dedicated node. Run with the isolated demo home idle."""
import json
import secrets
import subprocess
import time

from native import http, project, root, run, until

assert run("cluster", "status")["placed"] == 0
case = "bounded-" + secrets.token_hex(5)
other = case + "-two"
pc = "shared-" + secrets.token_hex(4)
args = ("project", "configure", "local", case)
run("tenant", "put", "local", "--pool", "private", "--machines", "4", "--allow-runc")
run("project", "issue", "local", case, "--save", case)
run(*args, "--cpu", "99", error="invalid_request")
run(*args, "--cpu", "500", "--mem", "144", "--active", "1", "--pending", "1",
    "--machines", "2", "--monthly-limit", "2")


def child(*a, **opts):
    return run(*a, profile=case, **opts)


def operations(name):
    return ("task", "run", pc, "project.digest", "--key", name)


identity = child("whoami")
assert (identity["maxActive"], identity["maxQueued"], identity["maxCpu"], identity["maxMem"],
        identity["monthlyLimit"]) == (1, 1, 500, 144, 2)
assert http(case, {"op": "project.configure", "tenant": "local", "project": case},403)["error"] == "denied"
child("computer", "create", pc, "--runtime", "runc", "--cpu", "501", error="project_quota")
a = child("computer", "create", pc, "--runtime", "runc", "--wait")
pending = child("computer", "create", other, "--runtime", "runc")
child("computer", "create", "extra", "--runtime", "runc", error="project_quota")
time.sleep(.35)
assert child("computer", "get", other)["state"] == "pending"
b = project("computer", "create", pc, "--runtime", "runc", "--wait")
assert a["id"] != b["id"]
assert run("nodes", "list")["items"][0]["reservedCpu"] == 1000
run("cluster", "pause")
try:
    first = child(*operations("run-one"), "--detach")
    child(*operations("run-two"), "--detach", error="project_full")
    assert http(case, {"op": "task.submit", "tool": "file.list",
                       "computer": pc, "key": "excess"}, 429)["retryAfterMs"] == 500
    sibling = project(*operations(case), "--detach")
    child("task", "get", str(sibling["id"]), error="not_found")
    project("task", "get", str(first["id"]), error="not_found")
    start = time.monotonic()
    attempt = subprocess.Popen([root / "cloud", "-p", case, "--json", *operations("run-two"),
                                "--retries", "4"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    time.sleep(.35)
    assert attempt.poll() is None
finally:
    run("cluster", "resume")
output, _ = attempt.communicate(timeout=20)
delay = round((time.monotonic()-start)*1000)
assert attempt.returncode == 0 and json.loads(output)["state"] == "succeeded" and delay >= 500
assert child(*operations("run-one"))["id"] == first["id"]
child(*operations("no-budget"), "--retries", "2", error="project_budget")
assert len(child("task", "list")["items"]) == 2
assert project("task", "wait", str(sibling["id"]))["state"] == "succeeded"
project("computer", "delete", pc, "--confirm", pc, "--wait")
child("computer", "sleep", pc, "--wait")
until(lambda: child("computer", "get", other)["online"])
run(*args, "--active", "1", "--pending", "64", "--cpu", "4000", "--mem", "4096")
identity = child("whoami")
assert (identity["maxQueued"], identity["maxCpu"], identity["maxMem"]) == (16,1000,288)
child("computer", "start", pc, "--wait")
run("cluster", "pause")
try:
    batch = [child("task","run", c, "project.digest", "--key", "batch-"+str(i), "--detach")
             for i,c in enumerate([pc,other]*4)]
finally:
    run("cluster", "resume")
until(lambda: child("task","get",str(batch[-1]["id"]))["state"] == "succeeded")
history = sorted((child("task","get",str(v["id"])) for v in batch),key=lambda j:j["dispatch"])
assert all(x["state"]=="succeeded" for x in history)
assert all(y["started"]>=x["finished"] for x,y in zip(history,history[1:]))
run("project", "issue", "local", case, "--rotate", "--save", case)
assert child("whoami")["maxActive"] == 1
for machine in (pc, other):
    child("computer", "delete", machine, "--confirm", machine, "--wait")
run("project","revoke","local",case)
run("tenant", "put", "local", "--pool", "private", "--allow-runc")
assert run("cluster", "status")["placed"] == 0
print(json.dumps({"sameNameDifferentProject":True,"isolatedReceipts":True,"budgetEnforced":True,
                  "retryObservedMs":delay,"boundedRetry":True,"rotationKeepsLimits":True,
                  "placementLimit":True,"siblingStillRuns":True,"nonOverlappingJobs":len(history),
                  "parentCapsApplied":True},sort_keys=True))
