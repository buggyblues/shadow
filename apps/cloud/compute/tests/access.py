"""Scoped delegation regression. Uses tests/native.py's disposable-home check."""
import json
import secrets
from native import project, run, until, http

profile = "agent-" + secrets.token_hex(4)
pc = "runner-" + secrets.token_hex(4)
owner = "alpha"
project("computer", "start", owner, "--wait")
project("computer", "create", pc, "--runtime", "runc", "--wait")
project("access", "issue", pc, "probe", "--tools", "system.info,agent.verify",
        "--ttl", "180", "--save", profile)


def delegated(*args, **kwargs):
    return run(*args, profile=profile, **kwargs)


identity = delegated("whoami")
assert identity["access"] == "probe"
assert sorted(identity["tools"]) == ["agent.verify", "system.info"]
assert [x["name"] for x in delegated("computer", "list")["items"]] == [pc]
assert "digest" not in project("access", "list", pc)["items"][0]
delegated("computer", "get", owner, error="not_found")
delegated("files", "list", pc, error="tool_denied")
delegated("computer", "stop", pc, error="denied")
delegated("access", "list", pc, error="denied")
delegated("events", error="denied")
prior = project("task", "run", pc, "system.info", "--key", profile + "-owner")
delegated("task", "get", str(prior["id"]), error="not_found")
delegated("task", "run", pc, "system.info", "--key", profile + "-owner", error="conflict")
permitted = delegated("task", "run", pc, "system.info", "--key", profile + "-probe")
assert permitted["state"] == "succeeded"
assert len(delegated("task", "list")["items"]) == 1
live = delegated("task", "run", pc, "agent.verify", "--key", profile + "-verify", "--detach")
until(lambda: project("task", "get", str(live["id"]))["state"] == "running")
queued = delegated("task", "run", pc, "system.info", "--key", profile + "-wait", "--detach")
assert queued["state"] == "queued"
project("access", "revoke", pc, "probe")
assert http(profile, {"op": "whoami"}, 403)["error"] == "denied"
for j in (live, queued):
    assert project("task", "get", str(j["id"]))["state"] == "cancelled"
until(lambda: project("computer", "get", pc)["online"])
assert project("computer", "get", owner)["online"]
usage = run("usage", "--hourly-price", "0.25")
assert 0 < usage["busyNodeSeconds"] < usage["reservedSeconds"]
assert abs(usage["busyNodeSeconds"] / 3600 * 0.25 - usage["busyNodeCost"]) < 0.000001
project("computer", "delete", pc, "--confirm", pc, "--wait")
print(json.dumps({"delegatedTool": True, "hiddenSibling": True, "noParentResults": True,
                  "cancelOnRevoke": True, "siblingUnaffected": True, "costIntervalsMerged": True,
                  "busyNodeSeconds": usage["busyNodeSeconds"], "reservedSeconds": usage["reservedSeconds"],
                  "exampleHourlyPrice": usage["hourlyPrice"], "exampleBusyCost": usage["busyNodeCost"]}))
