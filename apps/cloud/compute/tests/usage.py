"""Cross-check project shares on the native private node, including an idle computer."""
import json
import secrets
import time

from native import http, run

assert run("cluster", "status")["placed"] == 0
case = "cost-" + secrets.token_hex(5)
profiles = [case + "-a", case + "-b"]
for profile, cpu in zip(profiles, (250, 750)):
    run("project", "issue", "local", profile, "--save", profile)
    run("computer", "create", case, "--runtime", "runc", "--cpu", str(cpu), "--wait", profile=profile)


def measure():
    result = run("usage", "--hourly-price", "0.25")
    assert result["allocationBasis"] == "reserved_mcpu"
    assert result["busyNodeSeconds"] == result["allocatedNodeSeconds"]
    assert result["busyNodeCost"] == result["allocatedCost"]
    assert abs(sum(item["allocated_cost"] for item in result["items"]) - result["allocatedCost"]) < 1e-7
    rows = [e for e in result["items"] if e["project"] in profiles]
    assert [e["project"] for e in rows] == profiles
    return result, rows


before, start = measure()
run("task", "run", case, "system.info", "--key", case, profile=profiles[0])
time.sleep(1)
after, end = measure()
elapsed = after["busyNodeSeconds"] - before["busyNodeSeconds"]
assert abs((after["reservedSeconds"] - before["reservedSeconds"]) - 2*elapsed) < .003
deltas = [round(1000*(b["allocated_node_seconds"]-a["allocated_node_seconds"])) for a,b in zip(start,end)]
assert all(abs(delta - elapsed*cpu) <= 3 for delta,cpu in zip(deltas,(250,750)))
assert [row["total"] for row in end] == [1,0]
for profile in profiles:
    run("computer", "delete", case, "--confirm", case, "--wait", profile=profile)
    run("project", "revoke", "local", profile)
closed, final = measure()
for profile, expected in zip(profiles, final):
    scoped = run("usage", "--tenant", "local", "--project", profile, "--hourly-price", "0.25")
    assert scoped["items"] == [expected]
    assert 0 < scoped["allocatedNodeSeconds"] < scoped["busyNodeSeconds"]
    assert scoped["allocatedCost"] == expected["allocated_cost"]
    report = run("usage", "--project", profile)
    assert report["allocatedCost"] is None and report["items"][0]["allocated_cost"] is None
assert run("usage","--hourly-price","0")["allocatedCost"] == 0
assert http("demo", {"op":"usage"},403)["error"] == "denied"
for price in ("-1", "0.1234567", "1e3"):
    assert http("admin", {"op":"usage","hourlyPrice":price},400)["error"] == "invalid_price"
print(json.dumps({"reservedMilliCpu":[250,750],"overlapMs":round(1000*elapsed),"shareMs":deltas,
                  "zeroPrice":True,"absentPrice":True,"invalidPricesDenied":True,
                  "idleReservationIncluded":True,"filteredRowsStable":True,
                  "projectDenied":True,"closedCostSumsMatch":True}, sort_keys=True))
