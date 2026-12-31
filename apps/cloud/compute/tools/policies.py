#!/usr/bin/env python3
"""Independent policy scenarios. Never pool these with the fixed-window benchmark."""
import json
import sys
from collections import Counter
from pathlib import Path
from statistics import mean

from summarize import analyze, analyze_live, durations, percentile

data = Path(sys.argv[1]) if len(sys.argv)>1 else Path(__file__).resolve().parents[1] / "evidence"
root = data / "regression"


def read(name):
    lines = [json.loads(line) for line in (root/name).read_text().splitlines() if line.strip()]
    assert lines[-1]["scenario"] == "complete"
    return lines[:-1]


def reservations():
    runs = [read(f"queue-{i}.jsonl") for i in (1, 2, 3)]
    assert all(len(part) == 4 for part in runs)
    output = {}
    p99 = []
    total = completed = 0
    for group in zip(*runs):
        first = group[0]["first"]
        reserve = group[0]["reserveEach"]
        key = f"{first}-first/{reserve}"
        assert key not in output
        for row in group:
            assert row["first"] == first and row["reserveEach"] == reserve
            assert row["queueCap"] == len(row["jobs"]) == len({j["seq"] for j in row["jobs"]}) == 12
            assert len({j["id"] for j in row["jobs"]}) == 12
            assert len(row["waves"]) == 2
            for i, wave in enumerate(row["waves"]):
                assert (wave["tenant"] == first) == (i == 0)
                assert wave["accepted"] == (reserve if i else 12-reserve)
                assert wave["error"] == ("capacity_reserved" if reserve and not i else "cluster_full")
                assert wave["admission"]["clients"] == wave["accepted"]+wave["rejected"] == (64 if i else 192)
                assert wave["unusedReserved"] == (0 if i else reserve)
                assert wave["queued"] + wave["unusedReserved"] == 12
                assert wave["accepted"] == sum(j["tenant"] == wave["tenant"] for j in row["jobs"])
                p99.append(wave["admission"]["p99us"])
                total += wave["admission"]["clients"]
                completed += wave["accepted"]
        output[key] = {"admittedByArrival": [w["accepted"] for w in group[0]["waves"]],
                       "wallMs": [r["wallMs"] for r in group]}
    assert (total,completed) == (3072,144)
    return {"clients":total,"accepted":completed,"refused":total-completed,"arms":output,
            "p99us":[min(p99),max(p99)]}


def client_stats(rows):
    stats = durations(rows)
    for field in ("admittedMs", "observedMs", "retries"):
        values = [j["client"][field] for j in rows]
        stats[field] = {f"p{q}":percentile(values,q) for q in (50,95,99,100)}
    return stats


def clients(row):
    jobs = row["jobs"]
    assert row["scenario"] == "retry"
    assert row["peakQueue"] <= 12 and row["peakActive"] == 2
    assert len(jobs) == len({j["id"] for j in jobs}) == len({j["seq"] for j in jobs}) == 128
    assert Counter(j["tenant"] for j in jobs) == {"alpha":96,"beta":32}
    assert "".join("A" if j["tenant"]=="alpha" else "B" for j in jobs) == row["order"]
    assert len({j["binding"] for j in jobs}) == 4
    reasons = Counter()
    for j in jobs:
        obs = j["client"]
        assert obs["admittedMs"] <= obs["observedMs"] <= row["wallMs"] and obs["polls"] > 0
        assert obs["retries"] == sum(obs["refusals"].values())
        reasons.update(obs["refusals"])
    assert set(reasons) <= {"capacity_reserved","cluster_full","tenant_full","overloaded"}
    assert sum(reasons.values())+len(jobs) == row["admissionRequests"]
    assert all(e["queued"]<=12 and e["running"]<=2 for e in row["samples"])
    return {**client_stats(jobs), "rejections":dict(reasons),"order":row["order"],
            "admissionRequests":row["admissionRequests"],"admissionP99us":row["admissionP99us"],
            "connectMs":row["connectMs"],"wallMs":row["wallMs"],
            "nodeHoursPer1000":round(row["wallMs"]/len(jobs)/3600,5),
            "jobsPerSecond":round(1000*len(jobs)/row["wallMs"],4),
            "peakResidentMiB":{s:round(max(v[s]["peakKiB"] for v in row["samples"])/1024,3)
                               for s in ("controller","node","scheduler")},
            "minAvailableMiB":round(row["minAvailableKiB"]/1024,1),
            "meanRequests":round(mean(j["client"]["retries"]+1 for j in jobs),2),
            "tenants":{t:client_stats([j for j in jobs if j["tenant"]==t]) for t in ("alpha","beta")}}


def development_drive(report):
    assert report["schema"] == "ninoid.desktop.personal-drive.single-node.v1"
    workload = report["workload"]
    assert workload["git"]["statusClean"] and workload["git"]["fsckFull"]
    assert workload["offline"]["passed"] and workload["logins"]["clearedAndRestarted"]
    access = report["authorization"]
    assert access["anonymous"] == 401 and access["ownerWebsocket"] == 101
    assert all(access[key] == 403 for key in (
        "otherList", "otherPrivateHome", "otherDesktop", "otherTerminal", "wrongOrigin"))
    assert access["ticketReplayConnected"] is False
    assert sorted(access["concurrentLastSlot"]) == [201, 409] and access["idempotentReplay"] == 200
    storage = report["storage"]
    assert storage["restoredEntries"] == storage["entries"] > 0
    assert storage["restoredLogicalBytes"] == storage["logicalBytes"] > 0
    assert storage["originalUnchanged"] and storage["temporaryCopyRemoved"]
    pair = report["twoConcurrentSyntheticGuests"]
    assert pair["overQuota"] == "ENOSPC" and pair["neighborIntact"]
    assert pair["concurrentWriterRejected"] and pair["revokedLeaseRejected"]
    upgrade = report["loginsUpgrade"]
    assert upgrade["previousSealedCopyUnchanged"] and upgrade["consentReplay"] == 409
    assert upgrade["oldConsentAutomaticallyExpanded"] is False
    assert report["transientRegression"]["after"]["leaseLost"] is False


def independent_apps(report):
    lifecycle = report["lifecycle"]
    assert lifecycle["failedCandidateOldVersionReads"] > 0
    assert {"replay", "stale request rejected", "rollback creates new version",
            "separate sources and credentials"} <= set(lifecycle["ok"])
    updates, crash = report["simultaneousUpdates"], report["crash"]
    assert updates["admitted"] + updates["rejected429"] == updates["concurrentCreates"]
    assert updates["rejected429"] > 0
    for stream in (updates["allFiveApps"], crash["otherApp"]):
        assert stream["responses"] == stream["status200"] > 0
    assert crash["manualStart"] and crash["oldVisitRejected"] and crash["restoredConfigurationCheckedByDigest"]
    # Round 2 recorded a transient 503. Only rounds 3–7 measured cgroup continuity.
    rounds = report["rounds"]
    assert [r["round"] for r in rounds] == list(range(1, 8))
    assert [r["followupNodeStatus"] for r in rounds[:2]] == [200, 503]
    assert all(r["cgroupsUnchanged"] is None for r in rounds[:2])
    assert all(r["followupNodeStatus"] == 200 and r["cgroupsUnchanged"]
               and r["followupPairMs"] > 0 for r in rounds[2:])


def regressions():
    checked = []
    for path in sorted(root.glob("*.jsonl")):
        record = read(path.name)
        scenario = record[0]["scenario"]
        if scenario == "live":
            analyze_live([path])
        elif scenario == "saturation":
            row, = record
            dedicated=path.name.startswith("saturated-")
            assert dedicated == row["dedicated"] == row["onlineAtLimit"] != row["offlineBeyondTtl"]
            assert row["holdMs"] >= 4200 and (row["readyMs"] < row["holdMs"]) == dedicated
            jobs=row["jobs"]
            assert len(jobs)==len({j["id"] for j in jobs})==len({j["seq"] for j in jobs})==row["replays"]==16
            assert Counter(j["tenant"] for j in jobs)=={"alpha":8,"beta":8}
            assert row["verifiedGeneration"] and row["submitted"]==478
            assert set(row["refused"]) <= {"tenant_full","overloaded","cluster_full"}
            p=row["pressure"]
            assert p["clients"]==p["clientLimit"]==480 and p["droppedClients"]>0
            assert p["accepted"]==16 and p["backpressure"]==sum(row["refused"].values())==462
            assert p["unavailable"]==p["droppedNodes"]==p["rejected"]==0
            assert p["nodeConnections"]==int(dedicated) and p["dedicatedNodeChannel"]==dedicated
            assert dedicated or row["observedOffline"]
        elif scenario == "meter":
            row, = record
            assert row["cpuMilli"] == [500,1000] and row["runtime"] == ["runc","systrap"]
            assert row["filteredCostsMatch"] and row["deniedProjectMeter"]
            assert abs(row["reservedMs"] - 2*row["busyMs"]) <= 3
            assert abs(sum(row["tenantMs"]) - row["busyMs"]) <= 3
            assert all(abs(row["tenantMs"][i]-row["busyMs"]*cpu/1500) < 6 for i,cpu in enumerate(row["cpuMilli"]))
            assert abs(row["estimateMicros"] - row["busyMs"]*row["exampleHourlyPrice"]/3.6) <= 2
        elif scenario == "artifacts":
            jobs = record[0]["results"]
            assert Counter((j["tenant"], j["runtime"]) for j in jobs)=={("alpha","runc"):2,("beta","systrap"):2}
            assert all(0 < j["bytes"] <= 98304 and j["tool"].startswith("ffmpeg ") for j in jobs)
            assert all(j[key] for j in jobs for key in ("verified","crossTenantDenied","replayed","retainedAfterDeletion"))
        elif scenario == "assets":
            jobs = record[0]["results"]
            assert len(jobs)==4 and all(j["checked"] for j in jobs)
            assert Counter(j["runtime"] for j in jobs)=={"runc":2,"systrap":2}
        elif scenario in ("reservation","retry"):
            continue
        else:
            analyze([path])
        checked.append(path.name)
    for path in sorted(data.glob("*.json")):
        if path.name in ("summary.json","policies.json"):
            continue
        obj = json.loads(path.read_text())
        # A guest restart is an observation, expected only on the long outage.
        if obj.get("test")=="database-failover" and obj.get("mode")=="paired":
            assert obj.pop("leaseRestarted") is (obj["delaySeconds"]==23)
            assert obj["termsAdvanced"] and obj["liveSchedulerTerm"] and obj["sameGuest"]
        if path.name == "development-drive.json":
            development_drive(obj)
        elif path.name == "independent-apps.json":
            independent_apps(obj)
        else:
            flags = [v for v in obj.values() if isinstance(v,bool)]
            assert flags and all(flags), path
        checked.append(path.name)
    return checked


if __name__ == "__main__":
    stats = {}
    for name in ("retry","retry-swap","backoff","backoff-swap"):
        row, = read(f"settled-{name}.jsonl")
        assert row["runtime"] == name
        stats[name] = clients(row)
    print(json.dumps({"reservations":reservations(),"clientRuns":stats,"checked":regressions()},indent=2,sort_keys=True))
