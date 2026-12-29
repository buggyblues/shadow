"""Project and delegated conversation routing against a real control plane."""
import concurrent.futures
import json
import secrets
import time
from native import run, http, until, home


def exercise():
    assert run("cluster","status")["placed"] == 0
    scope = "routes-" + secrets.token_hex(4)
    delegate = scope+"-agent"
    second = scope+"-other"
    for name in (scope,second):
        run("project","issue","local",name,"--save",name)
    def project(*args,**options):
        return run(*args,profile=scope,**options)
    def rpc(op,expected=200,profile=scope,**params):
        return http(profile,dict(op=op,**params),expected)
    def bindings():
        return project("computer","bindings")["items"]
    def remove(name):
        project("computer","delete",name,"--confirm",name,"--wait")
    try:
        task=dict(context="edit",tool="system.info")
        assert rpc("computer.select",503,**task)["error"]=="no_eligible_computer"
        assert rpc("computer.bindings",403,profile="admin")["error"]=="denied"
        for preset in ("terminal","site"):
            project("computer","create",preset,"--preset",preset,"--runtime","runc","--wait")
        assert rpc("computer.select",503,profile=second,**task)["error"]=="no_eligible_computer"
        assert rpc("computer.select",404,profile=second,**task,computer="site")["error"]=="not_found"
        assert rpc("computer.select",400,**task,actor=7)["error"]=="invalid_context"
        assert rpc("computer.select",403,context="tool",tool="bot.turn")["error"]=="tool_denied"
        assert rpc("computer.select",**task,preset="site")["computer"]=="site"
        assert rpc("computer.select",context="load",tool="file.get",input={"name":"index.html"})["computer"]=="site"
        assert project("computer","select","edit","system.info")["reason"]=="automatic"
        assert not bindings()
        picker=rpc("computer.picker",**task)
        assert set(picker)=={"tenant","project","access","context","tool","targets","binding","recommended"}
        assert picker["context"]=="edit" and picker["binding"] is None and picker["recommended"]=="terminal"
        assert len(picker["targets"])==2 and all(set(x)=={"name","runtime","queue","held","ready"} for x in picker["targets"])
        assert rpc("computer.picker",profile=second,**task)["targets"]==[]
        assert rpc("computer.picker",400,**task,actor=1)["error"]=="invalid_context"
        assert rpc("computer.picker",403,context="edit",tool="report.create")["error"]=="tool_denied"
        # Many independent HTTPS connections race to submit one initial task.
        req=dict(context="edit",tool="file.put",input={"name":"result.txt","text":"one"},key="once")
        then=time.monotonic()
        with concurrent.futures.ThreadPoolExecutor(max_workers=24) as pool:
            jobs=list(pool.map(lambda _:rpc("task.dispatch",**req),range(32)))
        elapsed=round((time.monotonic()-then)*1000)
        assert len(set(r["id"] for r in jobs))==1 and sum(r.get("replayed",False) for r in jobs)==31
        assert project("task","wait",str(jobs[0]["id"]))["state"]=="succeeded"
        first,=bindings()
        assert first["computer"]=="terminal"
        assert all(r["selection"]["binding"]==first["id"] and r["selection"]["reason"]=="automatic" for r in jobs)
        assert rpc("computer.get",computer="terminal")["revision"]==2
        assert rpc("task.dispatch",409,**{**req,"context":"another"})["error"]=="conflict"
        assert rpc("computer.bind",409,**task,computer="site")["error"]=="binding_conflict"
        assert rpc("computer.select",409,**task,preset="site")["error"]=="preset_mismatch"
        project("computer","hold","terminal")
        held=rpc("computer.picker",**task)
        assert held["binding"]==dict(computer="terminal",id=first["id"]) and held["recommended"] is None
        assert held["targets"][0]["held"] and not held["targets"][0]["ready"] and held["targets"][1]["ready"]
        alternate=rpc("computer.picker",context="other",tool="system.info")
        assert alternate["binding"] is None and alternate["recommended"]=="site"
        assert rpc("task.dispatch",409,**task,key="blocked")["error"]=="human_control"
        assert rpc("computer.select",context="other",tool="system.info")["computer"]=="site"
        project("computer","release","terminal","--wait")
        project("computer","sleep","terminal","--wait")
        assert rpc("task.dispatch",503,**task,key="blocked")["error"]=="offline"
        project("computer","start","terminal","--wait")
        start=project("computer","get","terminal")
        reboot=project("computer","restart","terminal","--generation",str(start["generation"]),"--wait")
        assert reboot["generation"]>start["generation"]
        resumed=project("task","dispatch","edit","file.list","--key","resumed")
        assert resumed["selection"]["binding"]==first["id"] and resumed["selection"]["reason"]=="bound"
        assert resumed["selection"]["generation"]==reboot["generation"]
        project("access","issue","site","read-only","--tools","system.info","--save",delegate)
        subset=rpc("computer.picker",profile=delegate,**task)
        assert subset["binding"] is None and subset["access"]=="read-only"
        assert [x["name"] for x in subset["targets"]]==["site"] and subset["recommended"]=="site"
        assert rpc("computer.picker",403,profile=delegate,context="edit",tool="file.list")["error"]=="tool_denied"
        blocked=rpc("task.dispatch",403,profile=delegate,key="reject",context="edit",tool="file.list")
        assert blocked["error"]=="tool_denied"
        assert rpc("computer.bind",404,profile=delegate,computer="terminal",**task)["error"]=="not_found"
        child=rpc("task.dispatch",profile=delegate,**task,key="delegated")
        assert child["selection"]["reason"]=="grant" and child["selection"]["computer"]=="site"
        assert len(bindings())==1 and len(rpc("computer.bindings",profile=delegate)["items"])==1
        project("task","wait",str(child["id"]))
        project("access","revoke","site","read-only")
        assert rpc("computer.picker",403,profile=delegate,**task)["error"]=="denied"
        assert rpc("computer.select",403,profile=delegate,**task)["error"]=="denied"
        run("project","configure","local",scope,"--monthly-limit","1")
        assert rpc("task.dispatch",429,context="throttled",tool="system.info",key="full")["error"]=="project_budget"
        assert len(bindings())==1
        run("project","configure","local",scope,"--monthly-limit","0")
        project("computer","unbind","edit","--id",str(first["id"]))
        new=project("computer","bind","edit","system.info","--computer","site")
        assert new["reason"]=="manual" and new["binding"]!=first["id"]
        assert rpc("computer.unbind",409,context="edit",id=first["id"])["error"]=="stale_target"
        assert rpc("task.dispatch",**req)["id"]==jobs[0]["id"]
        assert project("computer","get","site")["revision"]==1
        remove("site")
        assert rpc("task.dispatch",409,**task,key="deleted")["error"]=="deleted"
        project("computer","unbind","edit","--id",str(new["binding"]))
        assert not bindings()
        remove("terminal")
        return dict(test="bindings",runtime="runc",requests=32,replays=31,singleWrite=True,
                    submissionBurstMs=elapsed,projectScope=True,delegationScope=True,manualPin=True,
                    previewReadOnly=True,revisionGuard=True,blockedWithoutFallback=True,
                    pickerChecked=True,heldNoSubstitution=True,scopeChecked=True,revokedPickerDenied=True,
                    continuity=True,admissionAtomic=True,replayAfterSwitch=True,fileLocality=True)
    finally:
        for name in (scope,second):
            run("project","revoke","local",name)
        for name in (scope,second,delegate):
            (home/(name+".token")).unlink(missing_ok=True)
        until(lambda:run("cluster","status")["placed"]==0)


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
