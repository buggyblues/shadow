"""Multiple concurrent clients sharing one computer across a leadership change.
Every logical write has a stable, unique key and a distinct report path.
"""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.client import HTTPSConnection,HTTPException
import json
import math
import os
import secrets
import signal
import ssl
from threading import Event
import time
from urllib.error import URLError
from native import project,run,http,home
from service_terms import ROLES,active,guard,candidates,verified_children,until,status,ms

N=48
QUEUE=16


def discard_body(request):
    tls=ssl.create_default_context(cafile=home/"cert.pem")
    conn=HTTPSConnection((home/"address").read_text().strip(),context=tls,timeout=6)
    headers={"Content-Type":"application/json","Authorization":"Bearer "+(home/"demo.token").read_text().strip()}
    try:
        conn.request("POST","/api/compute/v1/request",json.dumps(request),headers)
        with conn.getresponse() as r:
            assert r.status==200
            # Application has no durable job ID, only the original request.
    finally:
        conn.close()


def trial(fault):
    initial=guard()
    stable=[(home/f).read_bytes() for f in ("address","node.address","cert.der")]
    name="surge-"+secrets.token_hex(4)
    first=project("computer","create",name,"--runtime","runc","--wait")
    def request(i):
        return dict(op="task.dispatch",context=name,computer=name,tool="report.create",
            key=f"{name}-{i}",observeMs=0,input={"name":f"reports/run{i}.md","text":f"item {i}"})
    begin=0
    full=Event()
    def worker(i):
        seen=Counter()
        key=request(i)
        started=time.monotonic()
        while ms(started)<55000:
            try:
                response=http("demo",dict(key,observeMs=800),(200,409,429,503))
            except (URLError,HTTPException,TimeoutError,ConnectionError):
                seen["transport"]+=1
                time.sleep(.16)
                continue
            if "error" in response:
                code=response["error"]
                assert code in ("tenant_full","unavailable","offline","overloaded","not_ready","no_eligible_computer"),code
                if code=="tenant_full":
                    full.set()
                seen[code]+=1
                time.sleep(max(.10,response.get("retryAfterMs",200)/1000))
                continue
            if response["state"]=="succeeded":
                assert response["result"]["name"]==key["input"]["name"]
                assert response["result"]["sha256"]==sha256(key["input"]["text"].encode()).hexdigest()
                return dict(id=response["id"],time=ms(begin),seen=seen)
            assert response["state"] in ("queued","running"),response.get("issue")
            seen["pending"]+=1
            time.sleep(.19)
        raise TimeoutError("work did not converge")
    paused=False
    handles=[]
    before=status()
    try:
        run("cluster","pause")
        paused=True
        with ThreadPoolExecutor(max_workers=QUEUE) as pool:
            list(pool.map(lambda i:discard_body(request(i)),range(QUEUE)))
        assert status()["queued"]==QUEUE
        if fault!="none":
            for role in ROLES:
                pid=active(role,before[role+"Term"])
                fd=os.pidfd_open(pid)
                assert pid in verified_children()[role]
                handles.append((fd,pid,role))
        begin=time.monotonic()
        with ThreadPoolExecutor(max_workers=N) as pool:
            jobs=[pool.submit(worker,i) for i in range(N)]
            try:
                assert full.wait(4)
                if fault!="none":
                    for fd,_,_ in handles:
                        signal.pidfd_send_signal(fd,signal.SIGSTOP if fault=="pause" else signal.SIGKILL)
                    def elected():
                        row=status()
                        return row if row.get("schedulerOnline") and all(row[r+"Term"]>before[r+"Term"] for r in ROLES) else None
                    after=until(elected)
                    assert after["paused"] and after["queued"]==QUEUE
                handoff=ms(begin)
            finally:
                for fd,_,_ in handles:
                    if fault=="pause":
                        try:
                            signal.pidfd_send_signal(fd,signal.SIGCONT)
                        except ProcessLookupError:
                            pass
                    os.close(fd)
                until(lambda:status().get("schedulerOnline"))
                run("cluster","resume")
                paused=False
            rows=[job.result() for job in jobs]
        duration=ms(begin)
        assert len({row["id"] for row in rows})==N
        final=project("computer","get",name)
        assert final["revision"]==first["revision"]+N
        assert final["generation"]==first["generation"]
        assert until(candidates)["node"]==initial["node"]
        assert stable==[(home/f).read_bytes() for f in ("address","node.address","cert.der")]
        delays=sorted(r["time"] for r in rows)
        retries=sum((r["seen"] for r in rows),Counter())
        assert retries["tenant_full"]>0
        return dict(fault=fault,acknowledgedWithoutBody=QUEUE,clients=N,uniqueWrites=N,
                retries=retries,allDigestsVerified=True,sameGuest=True,sameAddresses=True,
                intakeAndHandoffMs=handoff,completeMs=duration,clientObservedMs=delays,
                p50Ms=delays[math.ceil(N*.5)-1],p95Ms=delays[math.ceil(N*.95)-1],
                p99Ms=delays[math.ceil(N*.99)-1],throughput=round(N*1000/duration,2))
    finally:
        until(lambda:status().get("schedulerOnline"))
        if paused:
            run("cluster","resume")
        until(lambda:not (status()["queued"] or status()["running"]),45)
        project("computer","delete",name,"--confirm",name,"--wait")


if __name__=="__main__":
    print(json.dumps({"test":"standby-queue","hostCount":1,"variants":[trial(m) for m in ("none","exit","pause")],
                      "verified":True},sort_keys=True))
