"""Controller and scheduler election on one VM. Requires a fresh native
--standby disposable home. Only the verified supervisor's children are signalled.
The DB checks use the disposable database's test role and roll back.
"""
from http.client import HTTPException
import json
import os
from pathlib import Path
import re
import secrets
import signal
import subprocess
import tempfile
import time
import urllib.error

from native import home, http, instance, project, run

ROLES=("controller","scheduler")


def ms(start):
    return round(1000*(time.monotonic()-start))


def until(fn,seconds=19):
    end=time.monotonic()+seconds
    while time.monotonic()<end:
        try:
            value=fn()
            if value:
                return value
        except (urllib.error.URLError,HTTPException,TimeoutError,ConnectionError):
            pass
        time.sleep(.05)
    raise AssertionError("timed out: "+fn.__name__)


def status():
    return http("admin",{"op":"cluster.status"},(200,503))


def verified_children():
    binary=Path(os.environ["NINOID_CLOUD_BIN"]).resolve(strict=True)
    parent=int((home/"cloud.pid").read_text())
    proc=Path("/proc")/str(parent)
    assert (proc/"exe").resolve(strict=True)==binary
    assert (proc/"cwd").resolve(strict=True)==home.resolve()
    assert (proc/"cmdline").read_bytes().endswith(b"service\0serve\0--standby\0")
    results={role:[] for role in (*ROLES,"node")}
    for pid in (proc/"task"/str(parent)/"children").read_text().split():
        p=Path("/proc")/pid
        parts=(p/"cmdline").read_bytes().split(b"\0")
        if len(parts)!=6 or parts[1:4]!=[b"--home",b".",b"service"]:
            continue
        role=parts[4].decode()
        if role not in results:
            continue
        assert (p/"exe").resolve(strict=True)==binary and (p/"cwd").resolve(strict=True)==home.resolve()
        results[role].append(int(pid))
    return results


def candidates():
    try:
        rows=verified_children()
        if len(rows["node"])==1 and all(len(rows[r])==2 for r in ROLES):
            return rows
    except (FileNotFoundError,ProcessLookupError):
        return None


def active(role,term):
    assert role in ROLES and type(term)==int
    query=f"""SELECT a.application_name FROM compute.service_terms s JOIN pg_stat_activity a
        ON s.owner_pid=a.pid AND s.owner_start=a.backend_start
        WHERE role_name='nc_{role}' AND a.usename='nc_{role}' AND s.term={term} AND s.expires>clock_timestamp()"""
    label=subprocess.check_output(["docker","exec","-i",instance+"-db","sh","-ec",
        'export PGPASSWORD="$(cat /run/pgpass)"; exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres'],
        text=True,input=query+";",timeout=6).strip()
    assert re.fullmatch(r"ninoid-leader-[0-9]+",label)
    pid=int(label.split("-")[-1])
    assert pid in verified_children()[role]
    return pid


def guard():
    assert __debug__ and os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    assert re.fullmatch(r"nc-[a-f0-9]{20}",instance)
    assert (home/"test-only").read_text().strip()==instance
    assert (home/"cluster").read_text().strip()=="term-lab" and not (home/"database.json").exists()
    owner=subprocess.check_output(["docker","inspect","--format",
        '{{index .Config.Labels "ninoid.compute"}} {{.HostConfig.NetworkMode}}',instance+"-db"],text=True)
    assert owner.strip()==instance+" none"
    assert not status()["computers"]
    return until(candidates)


def check_term(role,term,expect):
    assert role in ROLES and type(term)==int and term>0
    sql=f"BEGIN; SET SESSION AUTHORIZATION nc_{role}; SET LOCAL ninoid.service_term='{term}';"
    sql+="SELECT compute.request('fixture','{\"op\":\"whoami\"}');" if role=="controller" else "SELECT compute.scheduling_snapshot();"
    proc=subprocess.run(["docker","exec","-i",instance+"-db","sh","-ec",
        'export PGPASSWORD="$(cat /run/pgpass)"; exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres'],
        text=True,capture_output=True,input=sql+"ROLLBACK;\n",timeout=8)
    if expect:
        assert proc.returncode==0,"valid service lost access"
    else:
        assert proc.returncode and "inactive compute service" in proc.stderr,"stale term was not fenced"


def proc_metrics(pid):
    text=(Path("/proc")/str(pid)/"smaps_rollup").read_text()
    return {k:int(re.search("^"+k+r":\s+(\d+)",text,re.M)[1]) for k in ("Rss","Pss")}


def run_trial():
    candidates_at_start=guard()
    name="terms-"+secrets.token_hex(4)
    stable=[(home/f).read_bytes() for f in ("address","node.address","cert.der")]
    proof=[]
    result={"test":"service-terms","hostCount":1,"controllerProcesses":2,"schedulerProcesses":2,"cases":[]}
    initial=status()
    for role in ROLES:
        leader=active(role,initial[role+"Term"])
        waiting,=[pid for pid in candidates_at_start[role] if pid!=leader]
        result[role+"KiB"]={"active":proc_metrics(leader),"waiting":proc_metrics(waiting)}
        check_term(role,initial[role+"Term"],True)
    project("computer","create",name,"--runtime","runc","--wait")
    try:
        def commit(i):
            req=dict(op="task.dispatch",context=name,key=name+"-"+str(i),computer=name,tool="report.create",
                     input={"name":"reports/part"+str(i)+".md","text":"entry "+str(i)},observeMs=1200)
            def dispatch():
                row=http("demo",req,(200,409,429,503))
                if "error" in row or row.get("state") in ("running","queued"):
                    return None
                assert row["state"]=="succeeded",row.get("issue")
                return row
            job=until(dispatch)
            proof.append((req,job["id"],job["result"]["sha256"]))
        commit(0)
        cases=[(("controller",),False),(("scheduler",),False),(("controller",),True),
               (("scheduler",),True),(ROLES,True),(ROLES,False)]
        for idx,(roles,freeze) in enumerate(cases,1):
            before=status()
            until(candidates)
            handles=[]
            started=time.monotonic()
            try:
                for role in roles:
                    pid=active(role,before[role+"Term"])
                    fd=os.pidfd_open(pid)
                    assert pid in verified_children()[role]
                    handles.append((fd,pid,role))
                started=time.monotonic()
                for fd,_,_ in handles:
                    signal.pidfd_send_signal(fd,signal.SIGSTOP if freeze else signal.SIGKILL)
                def online():
                    row=status()
                    return row if all(row.get(r+"Term",0)>before[r+"Term"] for r in roles) and row.get("schedulerOnline") else None
                after=until(online)
                first=ms(started)
                assert all(after[r+"Term"]==before[r+"Term"]+int(r in roles) for r in ROLES)
                commit(idx)
                recovered=ms(started)
                for r in roles:
                    check_term(r,before[r+"Term"],False)
                    check_term(r,after[r+"Term"],True)
                req,job_id,digest=proof[idx-1]
                duplicate=http("demo",dict(req,observeMs=0))
                assert duplicate["id"]==job_id and duplicate["result"]["sha256"]==digest and duplicate["replayed"]
            finally:
                for fd,_,_ in handles:
                    if freeze:
                        try:
                            signal.pidfd_send_signal(fd,signal.SIGCONT)
                        except ProcessLookupError:
                            pass
                    os.close(fd)
            def replaced():
                current=candidates()
                if current and all(pid not in current[r] for _,pid,r in handles):
                    return current
            new=until(replaced,18)
            assert new["node"]==candidates_at_start["node"]
            confirmed=status()
            assert all(confirmed[r+"Term"]==after[r+"Term"] for r in ROLES)
            assert stable==[(home/f).read_bytes() for f in ("address","node.address","cert.der")]
            result["cases"].append(dict(roles=list(roles),fault="pause" if freeze else "exit",
                statusMs=first,writeMs=recovered,fenced=True,sameReceipt=True,oldProcessGone=True))
        with tempfile.TemporaryDirectory() as folder:
            for i,(req,job_id,digest) in enumerate(proof):
                previous=http("demo",{"op":"task.get","id":job_id})
                assert previous["result"]["sha256"]==digest
                path=Path(folder)/str(i)
                project("files","get",name,req["input"]["name"],str(path))
                assert path.read_text()==req["input"]["text"]
        result.update(stableEndpoint=True,sameNodeProcess=True,filesAfterFailover=len(proof),
                      uniqueReceipts=len(set(p[1] for p in proof)),oldTermsRejected=True)
        return result
    finally:
        until(lambda: status().get("schedulerOnline"))
        project("computer","delete",name,"--confirm",name,"--wait")


if __name__=="__main__":
    print(json.dumps(run_trial(),sort_keys=True))
