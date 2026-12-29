"""Exercise both a user process failure and the loss of its container.
Only stop the sole, verified, test-owned computer on a disposable idle node.
"""
import base64
import json
import os
import secrets
import subprocess
import time

from development import Machine, elapsed, guard, inventory
from native import home, instance, run
from sessions import until


def docker(*args):
    return subprocess.check_output(["docker",*args],text=True,timeout=12).strip()


def owned(row, volumes):
    assert (home/"instance").read_bytes()==(home/"test-only").read_bytes()
    assert run("cluster","status")["placed"]==1 and row["name"].startswith("startup-")
    assert row["preset"]=="development" and row["home"]=="local" and row["state"]=="ready"
    assert not row["busy"] and not row["queue"]
    guest="c%d-g%d"%(row["id"],row["generation"])
    ids=docker("ps","--no-trunc","-q","--filter","label=ninoid.compute="+instance,
               "--filter","label=ninoid.env="+guest).splitlines()
    cid,=ids
    assert len(cid)==64
    ins,=json.loads(docker("inspect","--type","container",cid))
    assert ins["Id"]==cid and ins["State"]["Running"]
    assert ins["Image"]==json.loads((home/"node.json").read_text())["image"]
    assert ins["Name"]=="/"+instance+"-vm1-"+guest
    assert ins["Config"]["Labels"]["ninoid.node"]=="vm1"
    mount,=[v for v in ins["Mounts"] if v["Destination"]=="/workspace"]
    assert mount["Type"]=="volume" and mount["Name"] in volumes
    assert ins["HostConfig"]["NetworkMode"]=="none" and ins["HostConfig"]["ReadonlyRootfs"]
    return cid


def exercise():
    guard()
    assert os.environ.get("NINOID_TEST_GUEST_FAILURE")=="1"
    machine=Machine("startup-"+secrets.token_hex(4))
    existing=inventory()
    receipt=dict(test="startup",runtime="runc")
    def status(state, starts=0):
        def condition(row):
            actual=row.get("homeService") or {}
            return row["online"] and actual.get("state")==state and actual["starts"]>=starts
        return machine.wait(condition,30)
    def install(script):
        data=base64.b64encode(script.encode()).decode()
        return machine.cmd('cd "$HOME" && echo '+data+' | base64 -d > entry.sh && ninoid-service install entry.sh && ninoid-service show')
    try:
        machine.send("computer.create",preset="development",runtime="runc")
        ready=machine.ready()
        status("disabled")
        volumes=inventory()-existing
        assert len(volumes)==1
        machine.attach()
        machine.cmd('cd "$HOME" && ln -s /tmp/missing-application bad && if ninoid-service install bad; then false; else true; fi')
        # Service state stays inside the workspace, never in the receipt.
        program="""if [ -e once ]; then echo resumed >> boots; else touch once; echo initial >> boots; exit 17; fi
exec python3 -u -c 'import os,time,sqlite3; c=sqlite3.connect("service.db"); c.execute("create table if not exists ticks(n int)"); c.execute("insert into ticks values (1)"); c.commit(); c.close(); open("alive","w").write(str(os.getpid())); time.sleep(600)'
"""
        start=time.monotonic()
        install(program)
        result=status("running",2)
        assert result["homeService"]["starts"]==2 and result["homeService"]["exit"]==17
        assert result["generation"]==ready["generation"] and result["owner_mode"]
        receipt["processRecoveryObservedMs"]=elapsed(start)
        machine.cmd('cd "$HOME" && test "$(wc -l < boots)" = 2 && test -s service.db')
        # Retry budget must cap a crash loop, even with the terminal attached.
        install("exit 22\n")
        result=status("failed",4)
        assert result["homeService"]==dict(starts=4,state="failed",exit=22)
        time.sleep(2.6)
        assert machine.get()["homeService"]==result["homeService"]
        machine.cmd("ninoid-service disable")
        status("disabled")
        install(program)
        status("running",1)
        machine.release()
        result=status("running",1)
        assert not result["owner_mode"] and result["generation"]>ready["generation"]
        old=owned(result,volumes)
        start=time.monotonic()
        stopped=docker("kill","--signal=KILL",old)
        assert old==stopped
        replacement=machine.ready(result["generation"])
        receipt["replacementReadyMs"]=elapsed(start)
        live=status("running",1)
        receipt["serviceObservedMs"]=elapsed(start)
        assert live["recoveries"]==1 and live["generation"]==result["generation"]+1
        assert live["generation"]==replacement["generation"] and not live["owner_mode"]
        assert any(e["kind"]=="computer.recovering" for e in live["recent"])
        assert inventory()==existing|volumes
        new=owned(live,volumes)
        assert new!=old
        assert not docker("ps","-aq","--filter","id="+old)
        machine.attach()
        machine.cmd('cd "$HOME" && python3 -c \'import sqlite3;c=sqlite3.connect("service.db");assert c.execute("pragma integrity_check").fetchone()==("ok",);assert c.execute("select count(*) from ticks").fetchone()[0]>=3\'')
        receipt["verifiedTerminalMs"]=elapsed(start)
        machine.cmd("ninoid-service disable")
        status("disabled")
        machine.release()
        status("disabled")
        machine.delete()
        assert inventory()==existing
        receipt.update(retryBudget=4,childExitHandled=True,interactiveSessionKept=True,linkRejected=True,
                       disabledPersists=True,restartedWithoutOwner=True,crashCircuitOpened=True,oldGuestFenced=True,
                       singleRecovery=True,sqliteVerified=True,noVolumeLeak=True)
        return receipt
    finally:
        machine.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
