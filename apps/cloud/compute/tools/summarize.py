#!/usr/bin/env python3
"""Rebuild compute/evidence/summary.json from de-identified, complete benchmark groups."""
import argparse
import json
import math
from collections import Counter, defaultdict
from pathlib import Path
from statistics import mean

def percentile(rows, pct):
    return sorted(rows)[math.ceil(len(rows) * pct / 100) - 1]

def durations(rows):
    def quant(values):
        return {f"p{q}": percentile(values, q) for q in (50, 95, 99)}
    cpu = [r["cpuUs"] for r in rows if r["cpuUs"] is not None]
    return {
        "successes": len(rows),
        "waitMs": quant([r["wait"] for r in rows]),
        "runMs": quant([r["run"] for r in rows]),
        "endMs": quant([r["wait"] + r["run"] for r in rows]),
        "measuredCpuJobs": len(cpu),
        "meanCpuSeconds": round(mean(cpu) / 1e6, 4) if cpu else None,
    }

def analyze(files):
    groups = defaultdict(list)
    ready = defaultdict(list)
    health = []
    for path in sorted(files):
        stream = [json.loads(line) for line in path.read_text().splitlines() if line.strip()]
        if not stream or stream[-1].get("scenario") != "complete":
            raise ValueError(f"incomplete run {path}")
        for record in stream[:-1]:
            scenario = record["scenario"]
            runtime = record.get("runtime", stream[-1]["plan"])
            if scenario == "create":
                ready[runtime].append(record["readyMs"])
            elif scenario == "lifecycle":
                assert all(v is True for k, v in record.items() if k != "scenario")
                health.append(path.name)
            else:
                jobs = record["jobs"]
                order = "".join("A" if j["tenant"] == "alpha" else "B" for j in jobs)
                assert order == record["order"] and len(jobs) == 32
                assert Counter(order) == Counter({"A": 16, "B": 16})
                assert len({j["id"] for j in jobs}) == 32
                assert len({j["seq"] for j in jobs}) == 32
                assert record["admission"]["clients"] == 128
                if scenario != "failover":
                    assert record["refused"] == 96
                    assert record["observedActive"] <= record["slots"]
                    if record["slots"] == 1:
                        weight = record["weightB"]
                        for i in range(1, len(order) + 1):
                            prefix = order[:i]
                            assert abs(prefix.count("B") - weight * i / (1 + weight)) <= 1
                            if max(prefix.count("A"), prefix.count("B")) == 16:
                                break
                if scenario not in ("equal", "weighted"):
                    owners = defaultdict(set)
                    for job in jobs:
                        owners[job["computer"]].add(job["binding"])
                    assert len(owners) == 4 and all(len(s) == 1 for s in owners.values())
                    assert len(set.union(*owners.values())) == 4
                groups[f"{runtime}/{scenario}"].append((path.name, record))
    output = {"lifecycle": health, "readyMs": dict(ready), "groups": {}}
    for group, batch in sorted(groups.items()):
        runs = [r for _, r in batch]
        jobs = [j for r in runs for j in r["jobs"]]
        ms = sum(r["wallMs"] for r in runs)
        s = {
            "files": [p for p, _ in batch], "runs": len(runs),
            "wallMs": ms, "clients": sum(r["admission"]["clients"] for r in runs),
            "refused": sum(r["refused"] for r in runs) if "refused" in runs[0] else None,
            "throughput": round(len(jobs) * 1000 / ms, 4),
            "nodeHoursPer1000": round(ms / len(jobs) / 3600, 5),
            "tenants": {t: durations([j for j in jobs if j["tenant"] == t]) for t in ("alpha", "beta")},
            **durations(jobs),
            "admission": {k: [r["admission"][k] for r in runs] for k in ("connectMs", "batchMs", "p95us", "p99us")},
            "rssMiB": {k: [round(r["admission"][k]["rssKiB"]/1024, 3) for r in runs] for k in ("controller", "scheduler", "node")},
            "orders": [r["order"] for r in runs],
        }
        peak = []
        for r in runs:
            for computer in {j["computer"] for j in r["jobs"]}:
                peak.append(max(j["peak"] for j in r["jobs"] if j["computer"] == computer))
        s["meanComputerPeakMiB"] = round(mean(peak) / (1024 * 1024), 2)
        if "schedulerMs" in runs[0]:
            s["recovery"] = {k: [r[k] for r in runs] for k in ("schedulerMs", "controllerMs", "offlineMs", "nodeMs")}
        output["groups"][group] = s
    return output

def analyze_live(files):
    result = {}
    for path in sorted(files):
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        assert len(rows)==2 and rows[1]["scenario"]=="complete"
        row = rows[0]
        if row["scenario"]=="lifecycle":
            assert all(v is True for k,v in row.items() if k!="scenario")
            continue
        assert row["scenario"]=="live" and row["requests"]==2048
        jobs = row["jobs"]
        assert len(jobs) == row["accepted"] == len({j["id"] for j in jobs})
        assert len(jobs)+row["refused"]==row["requests"]
        assert len({j["binding"] for j in jobs})==4
        waves = row["waves"]
        assert len(waves)==8
        counts = Counter()
        for wave in waves:
            assert wave["admission"]["clients"] == sum(wave["counts"].values()) == 256
            assert all(t["queued"] <= 8 and t["running"] <= 2 for t in wave["usage"])
            counts.update(wave["counts"])
        for tenant in ("alpha","beta"):
            assert counts[tenant+".accepted"] == sum(j["tenant"]==tenant for j in jobs)
        result[path.name] = {
          "counts": dict(counts),
          "batches": len(waves),
          "peakSlots": row["observedActive"],
          "wallMs": row["wallMs"],
          "maxAdmissionP99us": max(w["admission"]["p99us"] for w in waves),
          "minAdmissionP99us": min(w["admission"]["p99us"] for w in waves),
          "maxRssMiB": {role:round(max(w["admission"][role]["rssKiB"] for w in waves)/1024,3)
                        for role in ("controller","scheduler","node")},
          "tenants": {t:durations([j for j in jobs if j["tenant"]==t]) for t in ("alpha","beta")},
          **durations(jobs),
        }
    return result

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", nargs="?", type=Path, default=Path(__file__).resolve().parents[1] / "evidence")
    args = parser.parse_args()
    data = analyze(args.directory.glob("*.jsonl"))
    data["live"] = analyze_live(args.directory.glob("*.ndjson"))
    if not data["groups"]:
        raise SystemExit("No complete samples found")
    print(json.dumps(data, indent=2, sort_keys=True))
