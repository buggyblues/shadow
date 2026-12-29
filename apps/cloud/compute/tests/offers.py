"""Operator and project estimates. Use only on a disposable single-region cluster."""
import json
import secrets
from native import run, http, until


def exercise():
    status = run("cluster", "status")
    assert status["placed"] == 0
    case = "pricing-" + secrets.token_hex(4)
    run("project", "issue", "local", case, "--save", case)
    def project(*args, **options):
        return run(*args, profile=case, **options)
    initial = status["offer"]
    version = initial["version"]
    first = dict(op="cluster.offer", region="private-vm", version=version,
                 rates=dict(currency="CNY", vcpu=10000000, memoryGib=5000000, storageGib=1000000))
    last = None
    try:
        assert http(case, first, 403)["error"] == "denied"
        for rates in ({}, {**first["rates"],"vcpu":-1}, {**first["rates"],"currency":"bad"},
                      {**first["rates"],"sku":"extra"}):
            assert http("admin", {**first, "rates":rates}, 400)["error"]=="invalid_offer"
        last = run("cluster","offer","--region","private-vm","--version",str(version),
                   "--currency","CNY","--vcpu","10000000","--memory-gib","5000000","--storage-gib","1000000")
        assert last["version"]==version+1 and last["rates"]==first["rates"]
        assert http("admin", first, 409)["error"]=="stale_offer"
        options = project("computer","options")
        assert options["offer"]==last and options["os"]=="linux"
        item = next(r for r in options["items"] if r["preset"]=="terminal")
        choices = item["choices"]
        assert len(choices)==1 and choices[0]["drive"]
        plans = choices[0]["plans"]
        assert [p["tier"] for p in plans]==["compact","balanced","performance"]
        spec = dict(preset="terminal", os="linux", region="private-vm", runtime="runc", storageMiB=16,
                    offerVersion=last["version"])
        result = project("computer","quote","--runtime","runc","--preset","terminal","--region","private-vm",
                         "--storage-mib","16","--offer-version",str(last["version"]))
        assert result==http(case,dict(op="computer.quote",**spec)) and result["supported"] and result["free"]
        assert result["monthlyMicros"]==plans[0]["monthlyMicros"]==6265625
        assert not http(case,{**spec,"op":"computer.quote","cpu":4000})["supported"]
        assert http(case,{**spec,"op":"computer.quote","region":"other"},409)["error"]=="stale_offer"
        assert run("cluster","status")["placed"]==0
        for fields in ({"os":"windows"},{"os":"macos"},{"offerVersion":None},{"price":0},{"region":""}):
            assert http(case,{**spec,"op":"computer.create","computer":"invalid",**fields},400)["error"]=="invalid_configuration"
        last = run("cluster","offer","--region","private-vm","--version",str(last["version"]),"--clear")
        assert last["rates"] is None
        assert http(case,{**spec,"op":"computer.create","computer":"desk"},409)["error"]=="stale_offer"
        spec["offerVersion"]=last["version"]
        assert http(case,dict(op="computer.quote",**spec))["monthlyMicros"] is None
        pc = project("computer","create","desk","--runtime","runc","--region","private-vm","--storage-mib","16",
                     "--preset","terminal","--offer-version",str(last["version"]),"--wait")
        assert pc["offer"]==last and pc["storage_mib"]==16 and pc["online"]
        assert http(case,{**spec,"op":"computer.create","computer":"desk"})["id"]==pc["id"]
        project("computer","delete","desk","--confirm","desk","--wait")
        return dict(test="cluster-offer",plans=len(plans),adminOnly=True,priceMatches=True,readOnlyQuote=True,
                    regionGuard=True,unknownOSDenied=True,unsupportedFiltered=True,staleOfferDenied=True,
                    freeOfChargeNotAssumed=True,scopedCreate=True)
    finally:
        if last:
            restored=http("admin", {**initial, "op":"cluster.offer","version":last["version"]})
            assert restored["region"]==initial["region"] and restored["rates"]==initial["rates"]
        run("project","revoke","local",case)
        until(lambda:run("cluster","status")["placed"]==0)


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
