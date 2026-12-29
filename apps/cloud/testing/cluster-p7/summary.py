"""Recompute measured task and capacity metrics from the two JSONL traces."""
import json
from pathlib import Path
from math import ceil

def quantile(values, p):
    return sorted(values)[ceil(p * len(values)) - 1]

def summarize(batch):
    first, *warm = batch
    n = first["n"]
    assert [r["round"] for r in batch] == list(range(len(batch)))
    assert all(len(r["doneMs"]) == len(r["codeMs"]) == n for r in batch)
    wall = sum(r["wallMs"] for r in warm)
    times = [v for r in warm for v in r["doneMs"]]
    code = [v for r in warm for v in r["codeMs"]]
    count = len(times)
    return dict(rt=first["rt"], n=n, jobs=count, startupMaxMs=max(first["startupMs"]),
                p50=quantile(times,.50), p95=quantile(times,.95), p99=quantile(times,.99),
                codeP95=quantile(code,.95), videoP95=quantile([a-b for a,b in zip(times,code)],.95),
                wallMs=wall,
                tps=count*1000/wall, nodeHoursPer1000=wall/3600/count,
                cpuSecPerJob=sum(r["cpuUs"] for r in warm)/count/1e6,
                idleMiB=first["idle"]/n/2**20, meanPeakMiB=max(r["peak"] for r in batch)/n/2**20)

if __name__ == "__main__":
    for filename in ("steps.jsonl","continuous.jsonl"):
        rows = [json.loads(line) for line in Path(filename).read_text().splitlines() if line.startswith("{")]
        for rt in ("runc", "runsc"):
            for n in ([1,2,4,6] if filename=="steps.jsonl" else [4]):
                batch=[r for r in rows if r["rt"]==rt and r["n"]==n]
                assert len(batch) == (4 if filename=="steps.jsonl" else 17)
                print(json.dumps(summarize(batch)))
    for line in Path("burst.jsonl").read_text().splitlines():
        row=json.loads(line)
        if "spans" not in row:
            continue
        jobs=row["spans"]
        assert sorted(j[0] for j in jobs)==list(range(1,65))
        assert all(0<=sub<=start<end for _,sub,start,end in jobs)
        elapsed=max(j[3] for j in jobs)/1e6
        print(json.dumps(dict(rt=row["rt"], seconds=elapsed, throughput=64/elapsed,
            submitSpreadMs=max(j[1] for j in jobs)/1000,
            waitP95=quantile([s-a for _,a,s,d in jobs],.95)/1e6,
            endP95=quantile([d-a for _,a,s,d in jobs],.95)/1e6,
            endP99=quantile([d-a for _,a,s,d in jobs],.99)/1e6,
            tenantA=max(j[3] for j in jobs if j[0]%2==1)/1e6,
            tenantB=max(j[3] for j in jobs if j[0]%2==0)/1e6)))
