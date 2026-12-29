"""Monthly exposure in a disposable native --standby cluster, no external bills.
Prices below are synthetic. Only the active controller of this verified fixture
is restarted. The next-period check is a read-only projection on its database.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import secrets
import subprocess
import time

from handoff import check_vm, pause, fleet
from hosting import APP, BOT
from native import home, http, instance, run
from service_terms import active, ms, status, until

RATES=dict(currency="CNY",vcpu=10000000,memoryGib=5000000,storageGib=1000000)


def estimate(cpu,mem,storage):
    return (RATES["vcpu"]*cpu*1024+(RATES["memoryGib"]*mem+RATES["storageGib"]*storage)*1000+512000)//1024000


def admin(op,scope=None,code=200,**kwargs):
    if scope is not None:kwargs["project"]=scope
    return http("admin",dict(op="budget."+op,tenant="local",**kwargs),code)


def set_limit(scope,amount):
    args=["budget","set","local","--version",str(admin("get",scope)["version"]),
          "--currency","CNY","--limit-micros",str(amount)]
    if scope:args.extend(["--project",scope])
    state=run(*args)
    assert state["limitMicros"]==amount
    return state


def clear(scope):
    data=admin("get",scope)
    if data["limitMicros"] is not None:
        removed=admin("clear",scope,version=data["version"],confirm=scope or "local")
        assert removed["limitMicros"] is None and removed["version"]==data["version"]+1


def projected(scope):
    assert re.fullmatch(r"cap-[a-f0-9]{10}",scope)
    query=f"""BEGIN READ ONLY; SET LOCAL search_path=pg_catalog,compute,pg_temp;
    SELECT held FROM compute.budget_totals('local','{scope}','CNY',
      ((date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC')+interval '1 month') AT TIME ZONE 'UTC'),NULL);
    ROLLBACK;"""
    reply=subprocess.check_output(["docker","exec","-i",instance+"-db","sh","-ec",
        'export PGPASSWORD="$(cat /run/pgpass)"; exec psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d postgres'],
        text=True,input=query,timeout=8)
    return int(reply.strip())


def rpc(who,op,code=200,**kwargs):
    return http(who,dict(op=op,**kwargs),code)


def exercise():
    check_vm()
    assert (home/"cluster").read_text().strip()=="handoff-lab"
    initial=status()["offer"]
    assert initial["rates"] is None and admin("get")["limitMicros"] is None
    scopes=["cap-"+secrets.token_hex(5) for _ in range(2)]
    registered=[]
    result=dict(test="budget",syntheticRates=True,physicalHosts=1)
    try:
        for scope in scopes:
            run("project","issue","local",scope,"--save",scope)
            registered.append(scope)
        a,b=scopes
        raw=dict(op="budget.set",version=0,currency="CNY",limitMicros=0,tenant="local",project=a)
        assert http(a,raw,403)["error"]=="denied"
        assert rpc(a,"budget.get",403,tenant="local",project=b)["error"]=="denied"
        assert rpc(a,"budget.get",403,tenant="local")["error"]=="denied"
        assert rpc(a,"budget.get")["committedMicros"] is None
        for bad in (dict(project=""),dict(project=None),dict(limitMicros=-1),dict(limitMicros=9007199254740992),
                    dict(limitMicros=1.5),dict(version=None),dict(currency="cny"),dict(amount=9)):
            assert http("admin",dict(raw,**bad),400)["error"]=="invalid_request"
        assert http("admin",raw,409)["error"]=="budget_currency"
        rpc(a,"computer.create",computer="unpriced",runtime="runc",cpu=100,mem=128)
        card=http("admin",dict(initial,op="cluster.offer",rates=RATES))
        assert http("admin",raw,409)["error"]=="budget_currency"
        assert admin("get",a)["unpricedActive"]==1
        run("computer","delete","unpriced","--confirm","unpriced","--wait",profile=a)
        assert admin("get",a)["unpricedActive"]==0
        result.update(scopeProtected=True,noUnknownAsFree=True,invalidScopeDenied=True)
        base=admin("get")["committedMicros"]
        wanted=estimate(500,256,8)
        price=dict(currency="CNY",maxMonthlyMicros=wanted)
        def plan(profile):
            x=rpc(profile,"computer.plan",context="article",purpose="python")
            assert x["monthlyMicros"]==wanted and x["projectBudget"]["project"]==profile
            assert x["projectBudget"]["committedMicros"]==0
            return dict(op="computer.approve",context="article",proposal=x["proposal"],confirm=x["computer"],**price)
        obsolete=plan(a)
        set_limit(None,base+wanted)
        versions=[set_limit(x,wanted)["version"] for x in scopes]
        assert http(a,obsolete,409)["error"]=="stale_proposal"
        assert admin("set",a,409,version=versions[0]-1,currency="CNY",limitMicros=0)["error"]=="stale_version"
        for rates in (None,dict(RATES,currency="USD")):
            assert http("admin",dict(card,op="cluster.offer",rates=rates),409)["error"]=="budget_currency"
        assert admin("clear",a,400,version=versions[0],confirm=b)["error"]=="confirmation_required"
        plans={x:plan(x) for x in scopes}
        def approve(i):
            profile=scopes[i%2]
            return profile,http(profile,plans[profile],(200,429))
        at=time.monotonic()
        with ThreadPoolExecutor(max_workers=32) as group:
            rows=list(group.map(approve,range(32)))
        duration=ms(at)
        accepted=[(x,row) for x,row in rows if "error" not in row]
        refused=[(x,row) for x,row in rows if row.get("error")=="tenant_spend_limit"]
        assert len(accepted)==len(refused)==16, [r.get("error","ok") for _,r in rows]
        winner,first=accepted[0]
        loser=refused[0][0]
        assert winner!=loser and all(x==winner for x,r in accepted) and all(x==loser for x,r in refused)
        assert sum(r["replayed"] for _,r in accepted)==15 and len({r["binding"] for _,r in accepted})==1
        assert all(r["projectBudget"]["committedMicros"]==wanted for _,r in accepted)
        assert admin("get")["availableMicros"]==0 and rpc(loser,"budget.get")["availableMicros"]==wanted
        assert not rpc(loser,"computer.list")["items"] and not rpc(loser,"computer.bindings")["items"]
        assert len(rpc(winner,"computer.list")["items"])==1
        result.update(approvalBurstMs=duration,requests=32,projects=2,replays=15,uniqueMachines=1,refused=16,
                      noPartialBindings=True,priceParity=True,stalePolicyDenied=True,currencyGuarded=True)
        name=first["computer"]
        term=status()["controllerTerm"]
        os.close(pause("controller",active("controller",term)))
        until(lambda:status().get("controllerTerm",0)>term)
        assert http(winner,plans[winner])["replayed"]
        assert run("budget","get",profile=winner)==first["projectBudget"]
        assert admin("set",winner,409,version=1,currency="CNY",limitMicros=wanted-1)["error"]=="budget_below_committed"
        until(lambda:rpc(winner,"computer.get",computer=name)["state"]=="ready")
        run("computer","sleep",name,"--wait",profile=winner)
        def resize(cpu,code):
            current=rpc(winner,"computer.get",computer=name)
            return rpc(winner,"computer.resize",code,computer=name,cpu=cpu,mem=256,storageMiB=8,
                       version=current["config_version"],offerVersion=card["version"])
        assert admin("get",winner)["activeMicros"]==wanted
        assert resize(750,429)["error"]=="project_spend_limit"
        upper=estimate(750,256,8)
        set_limit(winner,upper)
        assert resize(750,429)["error"]=="tenant_spend_limit"
        set_limit(None,base+upper)
        assert resize(750,200)["cpu"]==750
        assert resize(400,200)["cpu"]==400
        reduced=estimate(400,256,8)
        changed=admin("get",winner)
        assert changed["activeMicros"]==reduced and changed["committedMicros"]==upper and changed["availableMicros"]==0
        assert projected(winner)==reduced
        run("computer","delete",name,"--confirm",name,"--wait",profile=winner)
        retired=admin("get",winner)
        assert retired["activeMicros"]==0 and retired["committedMicros"]==upper and projected(winner)==0
        assert rpc(winner,"computer.create",429,computer="fresh",cpu=100,mem=128,runtime="runc")["error"]=="project_spend_limit"
        assert not fleet()
        result.update(controllerReplay=True,initialMicros=wanted,peakMicros=upper,reducedMicros=reduced,
           zeroAfterRetiredRollover=True,activeCarryForward=True,resizeDifferenceOnly=True,sleepRetainsCap=True,
           noDeleteRefund=True,directChecked=True)
        service=estimate(250,128,0)
        set_limit(loser,0)
        set_limit(None,base+upper+service*2)
        for kind,code in (("app",APP),("bot",BOT)):
            req=dict(name="sample",key="deploy-"+kind,version=0,entry="main.py",files={"main.py":code},
                    runtime="runc",cpu=250,mem=128)
            assert rpc(loser,kind+".deploy",429,**req)["error"]=="project_spend_limit"
            assert rpc(loser,kind+".get",404,name="sample")["error"]=="not_found"
            set_limit(loser,service*(1 if kind=="app" else 2))
            assert rpc(loser,kind+".deploy",**req)["version"]==1
            assert rpc(loser,kind+".deploy",**req)["replayed"]
            until(lambda:rpc(loser,kind+".get",name="sample")["ready"])
            rpc(loser,kind+".stop",name="sample",version=1,confirm="sample")
            until(lambda:not fleet())
        assert admin("get",loser)["committedMicros"]==service*2 and admin("get")["availableMicros"]==0
        assert admin("get")["committedMicros"]==base+upper+2*service
        result.update(appEnforced=True,botEnforced=True,serviceMicros=service,tenantIncreaseMicros=upper+2*service,
                      releaseReplayOnce=True,zeroIsCeiling=True)
        clear(loser)
        assert rpc(loser,"budget.get")["committedMicros"]==2*service
        assert rpc(loser,"computer.create",429,computer="blocked",runtime="runc")["error"]=="tenant_spend_limit"
        result["clearKeepsHistory"]=True
    finally:
        for profile in registered:
            for item in rpc(profile,"computer.list")["items"]:
                if item["state"]!="deleted":
                    run("computer","delete",item["name"],"--confirm",item["name"],"--wait",profile=profile)
            for kind in ("app","bot"):
                current=rpc(profile,kind+".get",(200,404),name="sample")
                if current.get("active") or (current.get("latest") or {}).get("state")=="candidate":
                    rpc(profile,kind+".stop",name="sample",version=current["version"],confirm="sample")
            clear(profile)
            run("project","revoke","local",profile)
            (home/(profile+".token")).unlink(missing_ok=True)
        clear(None)
        card=status()["offer"]
        if card["rates"] is not None:
            http("admin",dict(initial,op="cluster.offer",version=card["version"]))
        until(lambda:not fleet())
    return result


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
