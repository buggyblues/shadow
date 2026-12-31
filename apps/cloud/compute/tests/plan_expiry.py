"""Confirm pending proposal TTL and rate limits without consuming any compute."""
import json
import os
import secrets
import time
from native import run, http, home

if __name__=="__main__":
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    scope="expires-"+secrets.token_hex(5)
    run("project","issue","local",scope,"--save",scope)
    try:
        start=time.monotonic()
        q=dict(op="computer.plan",purpose="documents")
        first=http(scope,{**q,"context":"once"})
        assert first["action"]=="create" and first["currency"] is None
        for n in range(31):
            http(scope,{**q,"context":"try-"+str(n)})
        assert http(scope,{**q,"context":"overflow"},429)["error"]=="proposal_quota"
        # Refreshing one context invalidates its previous pending request.
        http(scope,{**q,"context":"try-8"})
        time.sleep(max(0,121-(time.monotonic()-start)))
        attempted=dict(op="computer.approve",proposal=first["proposal"],context=first["context"],
                       confirm=first["computer"],acceptUnpriced=True)
        assert http(scope,attempted,(404,409))["error"] in ("not_found","stale_proposal")
        http(scope,{**q,"context":"allowed"})
        assert not http(scope,dict(op="computer.list"))["items"]
        assert not http(scope,dict(op="computer.bindings"))["items"]
        print(json.dumps(dict(pendingCap=32,elapsedMs=round((time.monotonic()-start)*1000),
                              expiredRejected=True,capacityReclaimed=True,noPlacement=True)))
    finally:
        run("project","revoke","local",scope)
        (home/(scope+".token")).unlink(missing_ok=True)
