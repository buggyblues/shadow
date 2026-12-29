"""Check the project-specific choices against real image contents and allocation."""
import base64
import json
import secrets
import time
from native import http, run, until, root


def exercise():
    assert run("cluster","status")["placed"]==0
    case="options-"+secrets.token_hex(4)
    limited=case+"-reader"
    run("project","issue","local",case,"--save",case)
    def project(*args,**options):
        return run(*args,profile=case,**options)
    def presets():
        available=project("computer","options")
        return {item["preset"]:item for item in available["items"]}
    def create(name, preset):
        return project("computer","create",name,"--preset",preset,"--runtime","runc","--wait")
    def remove(name):
        project("computer","delete",name,"--confirm",name,"--wait")
    timings={}
    drained=False
    try:
        assert http("admin",dict(op="computer.options"),403)["error"]=="denied"
        supported=presets()
        required={"terminal","desktop","media","workspace","site","bot","custom","game"}
        assert required <= set(supported) <= required|{"render","development"}
        if "render" not in supported:
            assert http(case,dict(op="computer.create",computer="render",runtime="runc",preset="render"),503)["error"]=="no_eligible_node"
        for preset, row in supported.items():
            assert [(r["runtime"],r["free"]) for r in row["choices"]]==[("runc", True)]
            assert row["choices"][0]["drive"]==(preset!="development") and row["choices"][0]["plans"][0]["cpu"]==row["cpu"]
            assert set(row)=={"preset","cpu","mem","choices","initialFiles","requires"}
            started=time.monotonic()
            pc=create(preset,preset)
            timings[preset]=round((time.monotonic()-started)*1000)
            assert pc["online"] and pc["preset"]==preset and pc["requirements"]==row["requires"]
            assert pc["cpu"]==row["cpu"] and pc["mem"]==row["mem"]
            assert create(preset,preset)["id"]==pc["id"]
            if preset=="desktop":
                project("access","issue",preset,"reader","--tools","system.info","--save",limited)
                assert http(limited,dict(op="computer.options"),403)["error"]=="denied"
                assert http(case,dict(op="computer.create",computer=preset,preset="custom",runtime="runc",
                                      cpu=row["cpu"],mem=row["mem"]),409)["error"]=="conflict"
            if preset=="media":
                assert "media.preview" in pc["tools"]
                assert not presets()["media"]["choices"][0]["free"]
            for path in row["initialFiles"]:
                data=project("task","run",preset,"file.get","--key","read-"+preset,
                             "--input","-",stdin=json.dumps({"name":path}).encode())
                actual=base64.b64decode(data["result"]["data"])
                expected = b"01\n02\n03\n" if path=="outline.txt" else (root/"examples"/path).read_bytes()
                assert actual==expected
            remove(preset)
        for fields in ({"preset":"unsupported"},{"_initial":{"secret":"aGk="}},{"_requires":[]},{"image":"own"}):
            assert http(case,dict(op="computer.create",computer="invalid",runtime="runc",**fields),400)["error"]=="invalid_configuration"
        run("project","configure","local",case,"--machines","1","--cpu","500","--mem","256")
        subset=presets()
        assert set(subset)=={"terminal","workspace","site","bot","custom"}
        assert http(case,dict(op="computer.create",computer="over",preset="media",runtime="runc"),429)["error"]=="project_quota"
        restarted=create("check","workspace")
        assert restarted["online"]
        assert project("computer","options")["remaining"]==0
        assert all(not option["choices"][0]["free"] for option in presets().values())
        project("computer","sleep","check","--wait")
        run("nodes","drain","vm1")
        drained=True
        assert not presets()
        assert http(case,dict(op="computer.start",computer="check"),503)["error"]=="no_eligible_node"
        run("nodes","resume","vm1")
        drained=False
        assert project("computer","start","check","--wait")["online"]
        remove("check")
        return dict(test="catalog",runtime="runc",defaultsMatch=True,filesMatch=True,
                    createReadyMs=timings,onePlacementOnRetry=True,quotaFilter=True,
                    unsupportedDenied=True,agentDenied=True,drainWithdrawsChoices=True)
    finally:
        if drained: run("nodes","resume","vm1")
        run("project","revoke","local",case)
        until(lambda:run("cluster","status")["placed"]==0)


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
