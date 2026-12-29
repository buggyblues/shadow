"""Same input and TLS workload for two separately built disposable versions.
Only inspect verified service pids and the test database's own v2 cgroup.
"""
import json
import os
from pathlib import Path
from statistics import median
import subprocess
import time
from native import home,instance
from service_terms import guard,proc_metrics,verified_children
from standby_load import trial


def group():
    marker=instance+"-db"
    ident,pid=subprocess.check_output(["docker","inspect","-f","{{.Id}} {{.State.Pid}}",marker],
                                     text=True).strip().split()
    prefix=Path("/sys/fs/cgroup")
    path=(Path("/proc")/pid/"cgroup").read_text().strip().removeprefix("0::")
    location=(prefix/path.lstrip("/")).resolve(strict=True)
    assert location.is_relative_to(prefix) and ident in location.name
    return location


def sample(pids,postgres):
    def ticks(pid):
        fields=(Path("/proc")/str(pid)/"stat").read_text().split(") ",1)[-1].split()
        return int(fields[11])+int(fields[12])
    pg_stats=dict(v.split() for v in (postgres/"cpu.stat").read_text().splitlines())
    return {
        "cpu":sum(ticks(pid) for pid in pids)/os.sysconf("SC_CLK_TCK"),
        "database":int(pg_stats["usage_usec"])/1e6,
        "pss":sum(proc_metrics(pid)["Pss"] for pid in pids),
        "databaseBytes":int((postgres/"memory.current").read_text()),
        "time":time.monotonic(),
    }


def cost(a,b):
    return dict(elapsedMs=round(1000*(b["time"]-a["time"])),
                serviceCpuMs=round(1000*(b["cpu"]-a["cpu"])),
                databaseCpuMs=round(1000*(b["database"]-a["database"])),
                servicePssKiB=b["pss"],databaseCgroupBytes=b["databaseBytes"])


if __name__=="__main__":
    children=guard()
    pids=[int((home/"cloud.pid").read_text()),*sum(children.values(),[])]
    assert len(pids)==6
    pg=group()
    time.sleep(1)
    a=sample(pids,pg)
    time.sleep(5)
    b=sample(pids,pg)
    runs=[]
    for _ in range(3):
        previous=sample(pids,pg)
        workload=trial("none")
        current=sample(pids,pg)
        assert verified_children()==children
        runs.append({**workload,**cost(previous,current)})
    print(json.dumps({"hostCount":1,"idle":cost(a,b),"runs":runs,"countsIncludeSupervisor":True,
            "medianThroughput":median(s["throughput"] for s in runs),
            "medianServiceCpuMs":median(s["serviceCpuMs"] for s in runs),
            "medianDatabaseCpuMs":median(s["databaseCpuMs"] for s in runs),
            "noServiceRestarts":True},sort_keys=True))
