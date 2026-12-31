"""Summarize the raw experiment without treating failed sessions as fast successes."""

import argparse
import json
import math
import statistics
from collections import Counter
from pathlib import Path


def pct(values, p):
    return round(sorted(values)[math.ceil(len(values) * p) - 1], 4) if values else None


def ratio(x, y):
    return round(x / y, 5) if y else None


def aggregate(rows, warm, price):
    jobs = [j for row in rows for j in row["jobs"]]
    n = rows[0]["n"]
    result = {"runtime": rows[0]["runtime"], "concurrency": n, "batches": len(rows)}
    if jobs and "seconds" in jobs[0]:
        total = len(jobs)
        times = [j["seconds"] for j in jobs if j["ok"]]
        ok = len(times)
        result.update(exits=dict(Counter(str(j["exit"]) for j in jobs)))
    elif warm:
        values = [step for j in jobs for step in j["steps"]]
        assert all(len(step) == 6 for step in values)
        result.update(
            opsP50=dict(
                zip(
                    ["read", "tabs", "inspect", "click", "type", "screenshot"],
                    [pct(v, 0.5) for v in zip(*values)],
                )
            )
        )
        ok = len(values)
        total = len(jobs) * 5
        times = list(map(sum, values))
        result.update(idleCores=statistics.mean(r["idleCores"] for r in rows))
    else:
        assert all(len(row["jobs"]) == n for row in rows)
        passed = [j for j in jobs if j["ok"]]
        ok = len(passed)
        total = len(jobs)
        times = [j["echo"] for j in passed]
        result.update(
            errors=dict(
                Counter(j.get("error") or "no diagnosis" for j in jobs if not j["ok"])
            ),
            rfbP50=pct([j["rfb"] for j in jobs if "rfb" in j], 0.5),
            paintP50=pct([j["paint"] for j in passed], 0.5),
            filterEvidence=dict(Counter(str(j["extraFilter"]) for j in passed)),
            pidLimitHits=sum(j["pidLimitHits"] for j in jobs)
            if all("pidLimitHits" in j for j in jobs)
            else None,
            oomKills=sum(j["oomKills"] for j in jobs)
            if all("oomKills" in j for j in jobs)
            else None,
        )
    cpu = sum(r["cpu"] for r in rows)
    elapsed = sum(r["elapsed"] for r in rows)
    result.update(
        success=ok,
        total=total,
        p50=pct(times, 0.5),
        p95=pct(times, 0.95),
        peakMiB=max(r["peakMiB"] for r in rows),
        avgIdleMiB=round(statistics.mean(r["idleMiB"] for r in rows), 2)
        if warm
        else None,
        cpuSeconds=round(cpu, 4),
        elapsedSeconds=round(elapsed, 4),
        cpuPerSuccess=ratio(cpu, ok),
        perSecond=ratio(ok, elapsed),
        costPer1000=ratio(price * 1000 * elapsed, 3600 * ok),
    )
    return result


def report(base, price):
    result = {"nodeHourlyPrice": price}
    for phase in ("samples", "tolerant", "supervised", "warm", "jobs"):
        path = base / (phase + ".jsonl")
        if not path.exists():
            continue
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        keys = sorted({(r["n"], r["runtime"]) for r in rows})
        result[phase] = [
            aggregate(
                [r for r in rows if (r["n"], r["runtime"]) == k], phase == "warm", price
            )
            for k in keys
        ]
    return result


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("directory", type=Path)
    p.add_argument("--price", type=float, default=1.0)
    args = p.parse_args()
    assert math.isfinite(args.price) and args.price >= 0
    print(json.dumps(report(args.directory, args.price), indent=2, allow_nan=False))
