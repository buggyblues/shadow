"""Disposable, project-scoped Linux proposal approvals. No external billing is used."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import secrets
import time

from native import run, http, until, home


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    status=run("cluster","status")
    assert not any(status[k] for k in ("computers","placed","running","pending","queued"))
    initial=status["offer"]
    assert initial["rates"] is None
    scope,second,delegate=["plan-"+secrets.token_hex(4) for _ in range(3)]
    for name in (scope,second):
        run("project","issue","local",name,"--save",name)
    def project(*args):
        return run(*args,profile=scope)
    def propose(context,purpose="python"):
        return project("computer","plan",context,purpose)
    def approval(x,**kw):
        return dict(op="computer.approve",context=x["context"],proposal=x["proposal"],confirm=x["computer"],**kw)
    def approve(x,code=200,**kw):
        return http(scope,approval(x,**kw),code)
    def machines():
        return project("computer","list")["items"]
    def bindings():
        return project("computer","bindings")["items"]
    rates={"currency":"CNY","vcpu":10_000_000,"memoryGib":5_000_000,"storageGib":1_000_000}
    last=None
    revoked=False
    try:
        request=dict(op="computer.plan",context="article",purpose="python")
        for extra in ({"image":"other"},{"_create":{}},{"purpose":"shell"},{"context":"/tmp"},{"cpu":1}):
            assert http(scope,{**request,**extra},400)["error"]=="invalid_request"
        pending=propose("article")
        assert pending["action"]=="create" and pending["monthlyMicros"] is None and pending["currency"] is None
        assert pending["os"]=="linux" and pending["preset"]=="terminal"
        assert not {"_initial","_requires","spec","_create","node","tenant"}&set(pending)
        assert not machines() and not bindings()
        assert approve(pending,409)["error"]=="unpriced"
        assert approve(pending,409,maxMonthlyMicros=0,currency="CNY")["error"]=="unpriced"
        assert http(second,approval(pending,acceptUnpriced=True),404)["error"]=="not_found"
        assert http(scope,{**approval(pending,acceptUnpriced=True),"context":"other"},404)["error"]=="not_found"
        assert http(scope,{**approval(pending,acceptUnpriced=True),"confirm":"wrong"},400)["error"]=="confirmation_required"
        assert http(scope,{**approval(pending,acceptUnpriced=True),"runtime":"runc"},400)["error"]=="invalid_request"
        last=http("admin",dict(op="cluster.offer",region="private-vm",version=initial["version"],rates=rates))
        assert approve(pending,409,acceptUnpriced=True)["error"]=="stale_offer"
        preview=propose("article")
        assert approve(pending,404,acceptUnpriced=True)["error"]=="not_found"
        wanted=preview["monthlyMicros"]
        price=dict(currency="CNY",maxMonthlyMicros=wanted)
        assert wanted==6257813 and preview["currency"]=="CNY"
        assert approve(preview,409,acceptUnpriced=True)["error"]=="price_limit"
        assert approve(preview,409,**{**price,"currency":"USD"})["error"]=="price_limit"
        assert approve(preview,409,**{**price,"maxMonthlyMicros":wanted-1})["error"]=="price_limit"
        assert not machines() and not bindings()
        started=time.monotonic()
        with ThreadPoolExecutor(max_workers=32) as pool:
            results=list(pool.map(lambda _:approve(preview,**price), range(32)))
        batch=round((time.monotonic()-started)*1000)
        assert sum(x["replayed"] for x in results)==31
        assert {x["computer"] for x in results}=={preview["computer"]}
        binding,=bindings()
        assert {x["binding"] for x in results}=={binding["id"]}
        assert approve(preview,409,**{**price,"maxMonthlyMicros":wanted+1})["error"]=="conflict"
        name=preview["computer"]
        assert project("computer","approve","article",preview["proposal"],"--confirm",name,"--currency","CNY",
                       "--max-monthly-micros",str(wanted))["replayed"]
        until(lambda:project("computer","get",name)["state"]=="ready")
        computer,=machines()
        assert computer["online"] and computer["name"]==name and computer["storage_mib"]==8
        events=http(scope,dict(op="events"))["items"]
        for kind in ("computer.create","computer.bind","computer.approve"):
            assert sum(e["kind"]==kind for e in events)==1
        assert preview["proposal"] not in json.dumps(events)
        task=project("task","dispatch","article","file.list","--key","initial")
        finished=project("task","wait",str(task["id"]))
        assert finished["state"]=="succeeded" and "report.py" in finished["result"]
        total=round((time.monotonic()-started)*1000)
        project("access","issue",name,"reader","--tools","system.info","--save",delegate)
        assert http(delegate,request,403)["error"]=="denied"
        assert http(delegate,approval(preview,**price),403)["error"]=="denied"
        assert http(scope,{**request,"purpose":"desktop"},409)["error"]=="preset_mismatch"
        reuse=propose("next")
        assert reuse["action"]=="reuse" and reuse["computer"]==name and reuse["monthlyMicros"] is None
        project("computer","hold",name)
        assert approve(reuse,409)["error"]=="human_control"
        project("computer","release",name,"--wait")
        # Hold/release without opening a session does not replace an idle guest.
        generation=project("computer","get",name)["generation"]
        assert generation==reuse["generation"]
        restarted=project("computer","restart",name,"--generation",str(generation),"--wait")
        assert restarted["generation"]>generation
        assert approve(reuse,409)["error"]=="stale_target"
        fresh=propose("next")
        assert approve(fresh)["computer"]==name and len(machines())==1
        project("computer","unbind","article","--id",str(binding["id"]))
        assert approve(preview,409,**price)["error"]=="stale_target"
        project("access","revoke",name,"reader")
        project("computer","delete",name,"--confirm",name,"--wait")
        plan=propose("revoke","documents")
        run("project","revoke","local",scope)
        revoked=True
        assert approve(plan,403,currency="CNY",maxMonthlyMicros=plan["monthlyMicros"])["error"]=="denied"
        return dict(requests=32,uniqueMachines=1,uniqueBindings=1,replays=31,
                    approvalBurstMs=batch,firstTaskMs=total,exactEstimate=wanted,
                    privateScope=True,priceChecked=True,noImplicitSpend=True,reuse=True,
                    revisionChecked=True,atomicBinding=True,singleAudit=True,revocation=True,
                    projectOnly=True,verifiedTask=True)
    finally:
        if not revoked:
            for item in machines():
                if item["owner_mode"]:
                    project("computer","discard",item["name"],"--confirm",item["name"])
                project("computer","delete",item["name"],"--confirm",item["name"],"--wait")
            run("project","revoke","local",scope)
        run("project","revoke","local",second)
        if last:
            restored=http("admin",{**initial,"op":"cluster.offer","version":last["version"]})
            assert restored["rates"]==initial["rates"] and restored["region"]==initial["region"]
        for item in (scope,second,delegate):
            (home/(item+".token")).unlink(missing_ok=True)
        until(lambda:run("cluster","status")["placed"]==0)


if __name__=="__main__":
    print(json.dumps(exercise(),indent=2))
