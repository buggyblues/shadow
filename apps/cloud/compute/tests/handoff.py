"""Two independent native Node Managers on one disposable host.
Only test --standby cluster children identified by procfs and pidfd can be
paused. The peer is a separate WSS principal, not a second failure domain.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
import secrets
import signal
import time

from development import Machine, inventory
from hosting import APP, BOT, invoke, publish, receipt, status as release_status, web
from native import docker, home, http, instance, project, run
from service_terms import active, candidates, ms, status, until, verified_children


def nodes():
    return {x["name"]:x for x in http("admin",{"op":"node.list"})["items"]}


def fleet():
    return http("admin",{"op":"fleet.list"})["items"]


def slot(unit):
    return next(x for x in fleet() if x["id"]==unit)


def expect_online(unit,node,gen):
    def placed():
        row=slot(unit)
        assert row["generation"]<=gen
        return row if row["state"]=="ready" and row["online"] and row["generation"]==gen and row["node"]==node else None
    return until(placed,32)


def command(row,dest):
    return dict(op="fleet.move",id=row["id"],node=row["node"],generation=row["generation"],
                destination=dest,confirm=row["id"])


def mounted(unit):
    ids=docker("ps","-a","--filter",f"label=ninoid.compute={instance}","--format","{{.Names}}").splitlines()
    return sorted(n for n in ids if f"-c{unit}-g" in n)


def pause(what,pid):
    fd=os.pidfd_open(pid)
    try:
        assert pid in verified_children()[what]
        signal.pidfd_send_signal(fd, signal.SIGSTOP if what=="node" else signal.SIGKILL)
    except BaseException:
        os.close(fd)
        raise
    return fd


@contextmanager
def hold_node():
    pid,=verified_children()["node"]
    fd=pause("node",pid)
    try:yield
    finally:
        try:signal.pidfd_send_signal(fd,signal.SIGCONT)
        finally:os.close(fd)


def check_vm():
    assert os.environ["NINOID_TEST_DISPOSABLE"]=="1"
    assert home.is_absolute() and home.name=="owner"
    assert (home/"cluster").read_text().strip()=="handoff-lab"
    peer=home.parent/"peer"
    assert (peer/"test-only").read_text().strip()==instance
    assert (peer/"instance").read_text().strip()==instance
    assert (peer/"node.token").read_bytes()!=(home/"node.token").read_bytes()
    assert not any((peer/key).exists() for key in ("admin.token","demo.token","postgres.password","key.der"))
    assert candidates() and status()["computers"]==0 and not inventory()
    n=nodes()
    assert set(n)=={"vm1","vm2"} and all(x["online"] and not x["draining"] for x in n.values())
    assert n["vm2"]["mem"]==512 and not n["vm2"]["incoming"]


def portable_fault(test):
    suffix=secrets.token_hex(5)
    pc=Machine("state-"+suffix)
    contender=Machine("wait-"+suffix)
    move_ms=[]
    try:
        run("nodes","drain","vm2")
        pc.send("computer.create",runtime="runc",preset="terminal",storageMiB=8,cpu=750,mem=384)
        start=pc.ready()
        assert "move_node" not in start
        unit=start["id"]
        run("nodes","resume","vm2")
        row=slot(unit)
        assert not row["diskPinned"] and row["node"]=="vm1"
        q=command(row,"vm2")
        assert http("demo",q,403)["error"]=="denied"
        assert http("admin",q,409)["error"]=="drain_first"
        pc.attach()
        pc.cmd('echo stored > "$HOME/keep" && echo snapshot > shared')
        run("nodes","drain","vm1")
        assert http("admin",q,409)["error"]=="human_control"
        run("nodes","resume","vm1")
        pc.release()
        row=slot(unit)
        assert row["node"]=="vm1"
        q=command(row,"vm2")
        key="body-"+suffix
        original=project("files","put",pc.name,"marker","-","--key",key,stdin=b"acknowledged")
        run("nodes","drain","vm1")
        assert http("admin",dict(q,destination="none"),503)["error"]=="no_eligible_node"
        assert http("admin",dict(q,confirm=unit+1),400)["error"]=="confirmation_required"
        assert http("admin",dict(q,generation=q["generation"]+1),409)["error"]=="stale_target"
        assert not nodes()["vm2"]["incoming"]
        with hold_node():
            at=time.monotonic()
            with ThreadPoolExecutor(max_workers=12) as group:
                receipts=list(group.map(lambda _:http("admin",q),range(12)))
            assert sum(x.get("replayed",False) for x in receipts)==11
            test["admit12Ms"]=ms(at)
            reserved=nodes()["vm2"]
            assert reserved["incoming"]==1 and reserved["reservedMem"]==384 and reserved["reservedCpu"]==750
            assert http("admin",dict(op="node.drain",node="vm2"),409)["error"]=="move_in_progress"
            contender.send("computer.create",runtime="runc",cpu=600,mem=192)
            term=status()["controllerTerm"]
            old=active("controller",term)
            tick=time.monotonic()
            os.close(pause("controller",old))
            until(lambda:status().get("controllerTerm",0)>term)
            test["controlRecoveryMs"]=ms(tick)
            until(lambda:not nodes()["vm1"]["online"] and nodes()["vm2"]["online"])
            while time.monotonic()<at+4.2:
                time.sleep(.1)
            assert slot(unit)["movingTo"]=="vm2" and slot(unit)["state"]=="removing"
            assert contender.get()["state"]=="pending"
            assert mounted(unit)==[f"{instance}-vm1-c{unit}-g{row['generation']}"]
            assert nodes()["vm2"]["incoming"]==1
            assert http("admin",q)["replayed"]
            test.update(offlineNoDuplicate=True,capacityHeld=True,repeatMoveReplays=11,blockedMs=ms(at))
            contender.delete()
            resume=time.monotonic()
        new=expect_online(unit,"vm2",row["generation"]+1)
        test["afterResumeMs"]=ms(resume)
        assert mounted(unit)==[f"{instance}-vm2-c{unit}-g{new['generation']}"]
        assert http("admin",q,409)["error"]=="stale_target"
        assert not new["movingTo"] and all(not n["incoming"] for n in nodes().values())
        assert project("files","put",pc.name,"marker","-","--key",key,stdin=b"acknowledged")["id"]==original["id"]
        pc.attach()
        pc.cmd('test "$(cat "$HOME/keep")" = stored && test "$(cat shared)" = snapshot && test "$(cat marker)" = acknowledged')
        pc.release()
        run("nodes","resume","vm1")
        test.update(savedHome=True,projectFiles=True,taskReceipt=True,oldGenerationRejected=True,
                    projectDenied=True,badConfirmationDenied=True,humanControlProtected=True)
        for i in range(6):
            row=slot(unit)
            dest="vm2" if row["node"]=="vm1" else "vm1"
            run("nodes","drain",row["node"])
            started=time.monotonic()
            ack=run("fleet","move",str(unit),"--node",row["node"],"--to",dest,
                "--generation",str(row["generation"]),"--confirm",str(unit))
            assert ack["ok"]
            ready=expect_online(unit,dest,row["generation"]+1)
            assert set(project("files","list",pc.name)["result"])>={"marker","shared"}
            move_ms.append(ms(started))
            assert mounted(unit)==[f"{instance}-{dest}-c{unit}-g{ready['generation']}"]
            run("nodes","resume",row["node"])
        test["moveThroughReadMs"]=move_ms
    finally:
        for n in ("vm1","vm2"):run("nodes","resume",n)
        contender.delete()
        pc.delete()


def managed(test):
    suffix=secrets.token_hex(5)
    app,bot="app-"+suffix,"bot-"+suffix
    named={"app":app,"bot":bot}
    durations=[]
    try:
        run("nodes","drain","vm2")
        for kind,code in (("app",APP),("bot",BOT)):
            publish(kind,named[kind],0,"deploy-"+kind+suffix,{"main.py":code})
        got={k:release_status(k,n,1,"active")["active"]["sha256"] for k,n in named.items()}
        assert sorted(x["kind"] for x in fleet())==["app","bot"]
        first=dict(name=bot,key="one-"+suffix,session="one",text="first")
        event=invoke("bot.send",**first)
        assert receipt(bot,first["key"])["reply"]=="1 first"
        web(app,"/before",1,"Hello /before")
        for i,(src,dest) in enumerate((("vm1","vm2"),("vm2","vm1")),2):
            run("nodes","resume",dest)
            run("nodes","drain",src)
            rows=fleet()
            assert len(rows)==2 and all(x["node"]==src for x in rows)
            at=time.monotonic()
            with ThreadPoolExecutor(max_workers=2) as pool:
                acks=list(pool.map(lambda x:http("admin",command(x,dest)),rows))
            assert all(x["ok"] for x in acks)
            for row in rows:
                unit=row["id"]
                joined=expect_online(unit,dest,row["generation"]+1)
                assert mounted(unit)==[f"{instance}-{dest}-c{unit}-g{joined['generation']}"]
            for k,name in named.items():
                assert release_status(k,name,1,"active")["active"]["sha256"]==got[k]
            web(app,"/after",1,"Hello /after")
            replay=invoke("bot.send",**first)
            assert replay["replayed"] and replay["id"]==event["id"]
            assert receipt(bot,first["key"])["reply"]=="1 first"
            key=f"more-{i}-{suffix}"
            invoke("bot.send",name=bot,key=key,session="one",text="next")
            assert receipt(bot,key)["reply"]==f"{i} next"
            durations.append(ms(at))
        test.update(appBotThroughReplyMs=durations,appSameBuild=True,botTurnOnce=True,botStatePreserved=True)
    finally:
        for n in ("vm1","vm2"):run("nodes","resume",n)
        for kind,name in named.items():
            record=invoke(kind+".get",(200,404),name=name)
            if "version" in record:
                invoke(kind+".stop",name=name,version=record["version"],confirm=name)
        until(lambda:not fleet())


def contended(test):
    pcs=[Machine("pair-"+secrets.token_hex(5)) for _ in range(2)]
    try:
        run("nodes","drain","vm2")
        for pc in pcs:
            pc.send("computer.create",runtime="runc",cpu=450,mem=320)
            pc.ready()
        run("nodes","resume","vm2")
        run("nodes","drain","vm1")
        rows=fleet()
        assert len(rows)==2 and all(x["node"]=="vm1" for x in rows)
        with ThreadPoolExecutor(max_workers=2) as pool:
            acks=list(pool.map(lambda x:http("admin",command(x,"vm2"),(200,429)),rows))
        assert sorted(x.get("error","accepted") for x in acks)==["accepted","move_capacity"]
        for row,ack in zip(rows,acks):
            success=bool(ack.get("ok"))
            expect_online(row["id"],"vm2" if success else "vm1",row["generation"]+int(success))
        assert all(x["reservedMem"]==320 and not x["incoming"] for x in nodes().values())
        test.update(noOvercommit=True,unmovedStillOnline=True)
    finally:
        for n in ("vm1","vm2"):run("nodes","resume",n)
        for pc in pcs:pc.delete()
    disk=Machine("local-"+secrets.token_hex(5))
    try:
        run("nodes","drain","vm2")
        disk.send("computer.create",preset="development",runtime="runc")
        row=slot(disk.ready()["id"])
        assert row["diskPinned"] and row["node"]=="vm1"
        run("nodes","resume","vm2")
        run("nodes","drain","vm1")
        assert http("admin",command(row,"vm2"),409)["error"]=="disk_pinned"
        assert not nodes()["vm2"]["incoming"] and slot(row["id"])["online"]
        test["pinnedVolumeProtected"]=True
    finally:
        for n in ("vm1","vm2"):run("nodes","resume",n)
        disk.delete()


def peer_handle():
    from pathlib import Path
    path=home.parent/"peer"
    assert home.name=="owner" and (home/"cluster").read_text().strip()=="handoff-lab"
    assert (path/"test-only").read_text().strip()==instance and (path/"instance").read_text().strip()==instance
    pid=int((path/"node.pid").read_text())
    fd=os.pidfd_open(pid)
    try:
        proc=Path("/proc")/str(pid)
        binary=Path(os.environ["NINOID_CLOUD_BIN"]).resolve(strict=True)
        assert (proc/"exe").resolve(strict=True)==binary
        assert (proc/"cwd").resolve(strict=True)==path.resolve()
        assert (proc/"cmdline").read_bytes()==os.fsencode(binary)+b"\0service\0node\0"
    except BaseException:
        os.close(fd)
        raise
    return fd


@contextmanager
def hold_peer():
    fd=peer_handle()
    try:
        signal.pidfd_send_signal(fd,signal.SIGSTOP)
        try:yield
        finally:signal.pidfd_send_signal(fd,signal.SIGCONT)
    finally:os.close(fd)


def dest_loss(test):
    pc=Machine("detach-"+secrets.token_hex(5))
    try:
        run("nodes","drain","vm2")
        pc.send("computer.create",runtime="runc",cpu=450,mem=256)
        unit=pc.ready()["id"]
        row=slot(unit)
        project("files","put",pc.name,"committed","-","--key","save-"+pc.name,stdin=b"confirmed")
        run("nodes","resume","vm2")
        run("nodes","drain","vm1")
        q=command(row,"vm2")
        redirect=dict(q,op="fleet.replan",node="vm2",destination="vm1")
        with hold_peer():
            with hold_node():
                at=time.monotonic()
                assert http("admin",q)["ok"]
                assert http("admin",redirect,409)["error"]=="stale_target"
                until(lambda:not nodes()["vm2"]["online"])
                assert slot(unit)["node"]=="vm1" and len(mounted(unit))==1
            until(lambda:slot(unit)["state"]=="pending" and not slot(unit)["node"])
            test["bothLostToPendingMs"]=ms(at)
            assert not mounted(unit) and nodes()["vm2"]["incoming"]==1
            assert http("demo",redirect,403)["error"]=="denied"
            assert http("admin",redirect,503)["error"]=="no_eligible_node"
            assert http("admin",dict(redirect,node="vm1"),409)["error"]=="stale_target"
            assert http("admin",dict(redirect,confirm=unit+1),400)["error"]=="confirmation_required"
            run("nodes","resume","vm1")
            at=time.monotonic()
            ack=run("fleet","replan",str(unit),"--node","vm2","--to","vm1",
                    "--generation",str(row["generation"]),"--confirm",str(unit))
            assert ack["ok"] and ack["state"]=="pending" and ack["generation"]==row["generation"]+1
            online=expect_online(unit,"vm1",row["generation"]+2)
            assert "committed" in project("files","list",pc.name)["result"]
            test["redirectThroughReadMs"]=ms(at)
            assert http("admin",redirect,409)["error"]=="stale_target"
            assert not nodes()["vm2"]["incoming"]
        until(lambda:nodes()["vm2"]["online"])
        assert not slot(unit)["movingTo"]
        assert mounted(unit)==[f"{instance}-vm1-c{unit}-g{online['generation']}"]
        test.update(noRedirectBeforeProof=True,lateDestinationFenced=True,staleRedirectDenied=True)
        run("nodes","drain","vm1")
        with hold_node():
            assert http("admin",command(online,"vm2"))["ok"]
            pc.send("computer.delete",confirm=pc.name)
            assert not nodes()["vm2"]["incoming"] and not slot(unit)["movingTo"]
        pc.wait(lambda r:r["state"]=="deleted")
        assert not mounted(unit)
        test["deleteCancelsMove"]=True
    finally:
        for n in ("vm1","vm2"):run("nodes","resume",n)
        pc.delete()


def exercise():
    check_vm()
    test={"test":"native-handoff","physicalHosts":1,"wssPrincipals":2}
    dest_loss(test)
    managed(test)
    contended(test)
    portable_fault(test)
    assert not fleet() and not inventory()
    return test


def repeat():
    rows=[exercise() for _ in range(3)]
    result={k:v for k,v in rows[0].items() if not k.endswith("Ms")}
    for row in rows:
        assert {k:v for k,v in row.items() if not k.endswith("Ms")}==result
    result["runs"]=[{k:v for k,v in row.items() if k.endswith("Ms")} for row in rows]
    return result


if __name__=="__main__":
    print(json.dumps(repeat(),sort_keys=True))
