"""Operator drain with an active project. Run only against a disposable native home."""
import json
import secrets

from native import project, run, http, until

case = "fleet-" + secrets.token_hex(4)
item = project("computer", "create", case, "--runtime", "runc", "--wait")
pc = item["id"]
gen = item["generation"]
args = ("fleet", "sleep", str(pc), "--generation", str(gen), "--node", "vm1", "--confirm", str(pc))


def placement():
    rows = run("fleet", "list", "--tenant", "local", "--project", "demo", "--after", str(pc - 1))["items"]
    return next(e for e in rows if e["id"] == pc)


row = placement()
assert not set(row) & {"name", "files", "tools", "cid", "verified", "result", "digest"}
assert row["node"] == "vm1" and row["online"] and row["generation"] == gen
assert http("demo", {"op": "fleet.list"}, 403)["error"] == "denied"
assert http("demo", {"op": "fleet.sleep", "id": pc, "generation": gen,
                     "node": "vm1", "confirm": pc}, 403)["error"] == "denied"
run(*args, error="drain_first")
run("cluster", "pause")
try:
    task = project("task", "run", case, "project.digest", "--key", case, "--detach")
    assert task["state"] == "queued"
    run("nodes", "drain", "vm1")
    assert placement()["queued"] == 1
    run(*args, error="busy")
    project("task", "run", case, "project.digest", "--key", case + "-retry", error="draining")
finally:
    run("cluster", "resume")
try:
    assert project("task", "wait", str(task["id"]))["state"] == "succeeded"
    project("computer", "hold", case)
    run(*args, error="human_control")
    project("computer", "release", case)
    run(*args[:-1], "0", error="confirmation_required")
    request = {"op": "fleet.sleep", "id": pc, "node": "vm1", "generation": gen, "confirm": pc}
    assert http("admin", dict(request, generation=gen + 1), 409)["error"] == "stale_target"
    assert run(*args)["state"] == "removing"
    until(lambda: placement()["state"] == "sleeping")
    assert placement()["node"] is None
finally:
    run("nodes", "resume", "vm1")
again = project("computer", "start", case, "--wait")
assert again["generation"] == gen + 1
run(*args, error="stale_target")
project("computer", "delete", case, "--confirm", case, "--wait")
print(json.dumps({"readOnlyInventory": True, "projectDenied": True, "busyProtected": True,
                  "heldProtected": True, "confirmedIdleDrain": True, "staleTargetDenied": True,
                  "generationChanged": True, "queuedCompleted": True}, sort_keys=True))
