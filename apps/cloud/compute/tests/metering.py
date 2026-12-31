"""Measure overlapping product reservations on one actual development node."""
import json
import secrets
import time
from decimal import Decimal
from native import run, http, until
from hosting import BOT


def exercise():
    assert run("cluster", "status")["placed"] == 0
    case="meter-"+secrets.token_hex(4)
    cpu={"computer":500,"app":250,"bot":250}
    common=("--tenant","local","--project",case)
    price=("--hourly-price","0.25")

    def call(op,**data):
        return http(case,dict(op=op,**data))

    def usage(*args):
        return run("usage",*common,*price,*args)

    def verify():
        totals=usage()
        assert totals["allocationBasis"]=="reserved_mcpu"
        whole = run("usage", *price)
        assert whole["allocatedNodeSeconds"] == whole["busyNodeSeconds"]
        assert whole["allocatedCost"] == whole["busyNodeCost"]
        # Whole-machine endpoints are rounded once. A disjoint project
        # subtracts two rounded endpoints. Their difference can be one unit.
        assert abs(Decimal(str(totals["allocatedNodeSeconds"]))-Decimal(str(totals["busyNodeSeconds"])))<=Decimal("0.001")
        assert abs(Decimal(str(totals["allocatedCost"]))-Decimal(str(totals["busyNodeCost"])))<=Decimal("0.000001")
        rows={x["kind"]:x for x in totals["items"]}
        assert len(totals["items"])==3 and set(rows)==set(cpu)
        for key,total in [("allocated_cost","allocatedCost"),("allocated_node_seconds","allocatedNodeSeconds")]:
            assert sum(Decimal(str(row[key])) for row in rows.values())==Decimal(str(totals[total]))
        return totals,rows

    run("project","issue","local",case,"--save",case)
    try:
        for kind,text,entry in (("bot",BOT,"notes.py"),("app","<h1>Portal</h1>","index.html")):
            call(kind+".deploy",name=kind,runtime="runc",version=0,entry=entry,
                 files={entry:text},key="first",cpu=cpu[kind],mem=128)
        run("computer","create","edit","--cpu","500","--wait","--runtime","runc",profile=case)
        for kind in ("app","bot"):
            until(lambda:call(kind+".get",name=kind)["ready"])
        for kind in cpu:
            item,=run("fleet","list",*common,"--kind",kind)["items"]
            assert item["kind"]==kind and item["cpu"]==cpu[kind] and item["online"]
            assert not ({"name","files","entry","origin","manifest","logs","digest","cid"} & item.keys())
        start,first=verify()
        assert call("app.request",name="app",path="/")["status"]==200
        run("task","run","edit","system.info","--key","one",profile=case)
        assert run("bot","send","bot","test","--session","inbox","--key","one","--wait",profile=case)["reply"]=="1 test"
        time.sleep(1.5)
        end,last=verify()
        delta=round(1000*(end["busyNodeSeconds"]-start["busyNodeSeconds"]))
        assert abs((end["reservedSeconds"]-start["reservedSeconds"])*1000 - 3*delta)<=3
        shares={}
        for kind,weight in cpu.items():
            shares[kind]=round(1000*(last[kind]["allocated_node_seconds"]-first[kind]["allocated_node_seconds"]))
            assert abs(shares[kind]-delta*weight/sum(cpu.values()))<=3
            assert last[kind]["succeeded"]==int(kind!="app")
        for op in ("fleet.list","usage"):
            assert http("admin",{"op":op,"kind":"other"},400)["error"]=="invalid_kind"
            assert http(case,{"op":op,"kind":"app"},403)["error"]=="denied"
    finally:
        run("project","revoke","local",case)
        until(lambda:run("cluster","status")["placed"]==0)
    totals,rows=verify()
    for kind,row in rows.items():
        scoped=usage("--kind",kind)
        assert scoped["items"]==[row]
        assert scoped["allocatedCost"]==row["allocated_cost"]
        assert 0<scoped["allocatedNodeSeconds"]<scoped["busyNodeSeconds"]
    # A later project which sorts ahead of this one must never change an
    # earlier closed entry (including its rounding), even mid-allocation.
    other = "a-" + case
    run("project","issue","local",other,"--save",other)
    fluctuations=0
    try:
        run("computer","create","edit","--wait","--runtime","runc",profile=other)
        for _ in range(32):
            if usage() != totals:
                fluctuations+=1
    finally:
        run("project","revoke","local",other)
        until(lambda:run("cluster","status")["placed"]==0)
    assert fluctuations==0, "closed usage shifted on later allocation"
    return dict(test="product-metering",runtime="runc",shareMs=shares,overlapMs=delta,
                changedClosedReadings=fluctuations,closedReadings=32,
                scopeCostDeltaMicros=round(1e6*(totals["allocatedCost"]-totals["busyNodeCost"])),
                reservationMilliCPU=cpu,pricePerHour=0.25,filteredShareStable=True,
                busyEqualsAllocated=True,operatorMetadataOnly=True,projectDenied=True,
                closedAllocatedCost=totals["allocatedCost"],closedBusySeconds=totals["busyNodeSeconds"])


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
