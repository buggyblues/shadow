"""Bounded, authorization-checked delivery over the normal HTTP entry point."""
from concurrent.futures import ThreadPoolExecutor
import json
import secrets
import time
from native import http,project,run


def dispatch():
    assert run("cluster","status")["computers"]==0
    name="observe-"+secrets.token_hex(4)
    project("computer","create",name,"--runtime","runc","--wait")
    try:
        req={"op":"task.dispatch","key":name,"context":name,"computer":name,"tool":"file.list"}
        for value in (-1,None,True,0.1,1501,"20"):
            assert http("demo",dict(req,observeMs=value),400)["error"]=="invalid_request"
        first=http("demo",dict(req,observeMs=1500))
        assert first["state"]=="succeeded" and first["result"]==[]
        retry=http("demo",dict(req,observeMs=0))
        assert retry["replayed"] and retry["id"]==first["id"]
        assert http("demo",dict(req,observeMs=1,tool="system.info"),409)["error"]=="conflict"
        early=http("demo",dict(req,observeMs=1,key=name+"-next"))
        assert project("task","wait",str(early["id"]))["state"]=="succeeded"
        start=time.monotonic()
        def run_one(i):
            return http("demo",dict(req,key=name+"-batch",tool="report.create",observeMs=(1200 if i%3 else 1),
                        input={"name":"reports/once.md","text":"one"}))
        with ThreadPoolExecutor(max_workers=32) as pool:
            calls=list(pool.map(run_one,range(96)))
        assert len(set(v["id"] for v in calls))==1 and sum(bool(v.get("replayed")) for v in calls)==95
        final=project("task","wait",str(calls[0]["id"]))
        assert final["state"]=="succeeded" and final["result"]["name"]=="reports/once.md"
        assert all(v["selection"]["binding"]==first["selection"]["binding"] for v in calls)
        assert all(v["state"] in ("running","queued") or v["result"]==final["result"] for v in calls)
        assert project("task","dispatch",name,"file.list","--key",name+"-cli","--observe-ms","1500","--detach")["state"]=="succeeded"
        return {"invalidRejected":6,"committedInReply":True,"changedBudgetRetry":True,
            "conflictDenied":True,"earlyState":early["state"],"reconciled":True,
            "batchCalls":len(calls),"workers":32,"committed":1,"sharedBinding":True,
            "returnedComplete":sum(v["state"]=="succeeded" for v in calls),
            "includingReconcileAndCliMs":round((time.monotonic()-start)*1000)}
    finally:
        project("computer","delete",name,"--confirm",name,"--wait")


if __name__=="__main__":
    print(json.dumps(dispatch(),sort_keys=True))
