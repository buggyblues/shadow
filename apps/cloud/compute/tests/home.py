"""Verify a real user's tools, SQLite and binary data across hold/release and sleep."""
import json
import os
import secrets
import time
from sessions import connect, rpc, until, wait_text


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    name="home-"+secrets.token_hex(4)
    current=None
    def pc(op, expected=200, **params):
        return rpc(op,expected,computer=name,**params)
    def get():
        return pc("computer.get")
    def ready():
        row=get()
        return row if row["state"]=="ready" and row["online"] and not row["owner_mode"] else None
    def refreshed(known):
        def current():
            r=get()
            if r["generation"]==known["generation"] and r["online"] and r["metrics"]:
                return r
        return until(current)
    def start():
        nonlocal current
        pc("computer.hold")
        current=connect(pc("session.open",mode="terminal",columns=125,rows=28))
        wait_text(current,b"work")
    def stop():
        nonlocal current
        if current:
            current.close()
            current=None
    marker=7400
    def run(command):
        nonlocal marker
        marker+=17
        current.send_binary((command+" && echo $((123+"+str(marker)+"))\r").encode())
        wait_text(current,str(123+marker).encode())
    def saved():
        v=get()
        return v if v["workspace_state"]=="live" else None

    try:
        assert pc("computer.create",400,runtime="runc",storageMiB=64,mem=128)["error"]=="invalid_configuration"
        first=pc("computer.create",runtime="runc",preset="terminal",storageMiB=8,mem=256)
        assert first["storage_mib"]==8 and first["drive_bytes"]==0 and "drive" in first["requirements"]
        assert pc("computer.create",409,runtime="runc",preset="terminal",storageMiB=16,mem=256)["error"]=="conflict"
        generation=until(ready)["generation"]
        start()
        run('test "$HOME" = /data')
        # Include non-text data larger than the project file limit and a real user module.
        run("python3 -c 'import site,pathlib; p=pathlib.Path(site.getusersitepackages()); p.mkdir(parents=True); (p/\"nino_demo.py\").write_text(\"VALUE=4921\")'")
        run("python3 -c 'from pathlib import Path; Path(\"/data/素材.bin\").write_bytes(bytes(range(256))*5121); import nino_demo; assert nino_demo.VALUE==4921'")
        run("python3 -c 'import sqlite3; c=sqlite3.connect(\"/data/data.db\"); c.execute(\"create table n(v integer)\"); c.execute(\"insert into n values(123)\"); c.commit(); c.close()'")
        run("echo shared > project.txt")
        run(r"""python3 -c 'import os, errno; f=os.statvfs("/data"); assert f.f_blocks*f.f_frsize == 8388608; exec("try:\n open(\"/data/fill\",\"wb\").write(bytes(9437184))\nexcept OSError as e:\n assert e.errno==errno.ENOSPC\nelse:\n raise Exception()"); os.unlink("/data/fill")'""")
        t=time.monotonic()
        pc("session.save")
        prior=until(saved,45)
        assert not prior["issue"] and 1310976<prior["drive_bytes"]<=8388608,prior["issue"]
        saving=round((time.monotonic()-t)*1000)
        run("ln -s data.db /data/not-a-file")
        pc("session.save")
        failed=until(saved)
        assert failed["issue"]=="unsupported_entry" and prior["drive_version"]==failed["drive_version"]
        assert failed["revision"]==prior["revision"]
        run("unlink /data/not-a-file")
        stop()
        pc("computer.release")
        second=until(ready,50)
        assert second["generation"]>generation and second["drive_version"]>prior["drive_version"]
        pin=pc("snapshot.create",snapshot="public")["snapshot"]
        assert set(pin["paths"])=={"report.py","project.txt"}
        pc("computer.sleep")
        until(lambda:get()["state"]=="sleeping")
        asleep=get()
        assert asleep["metrics"] is None and not asleep["started"]
        changes=dict(version=asleep["config_version"],offerVersion=asleep["offer"]["version"],
                     cpu=750,mem=384,storageMiB=16)
        assert pc("computer.resize",409,**{**changes,"storageMiB":0})["error"]=="storage_shrink"
        assert pc("computer.resize",409,**{**changes,"offerVersion":changes["offerVersion"]+1})["error"]=="stale_offer"
        upgraded=pc("computer.resize",**changes)
        assert upgraded["storage_mib"]==16 and upgraded["drive_version"]==asleep["drive_version"]
        assert upgraded["config_version"]==asleep["config_version"]+1
        assert pc("computer.resize",409,**changes)["error"]=="stale_version"
        pc("computer.start")
        renewed=until(ready)
        assert pc("computer.resize",409,**{**changes,"version":upgraded["config_version"]})["error"]=="stop_first"
        assert pc("computer.restart",409,generation=second["generation"])["error"]=="stale_target"
        pc("computer.restart",generation=renewed["generation"])
        restarted=until(ready)
        assert restarted["generation"]>renewed["generation"] and restarted["revision"]==renewed["revision"]
        assert refreshed(restarted)["metrics"]["memoryBytes"]<=384*1048576
        t=time.monotonic()
        start()
        restoring=round((time.monotonic()-t)*1000)
        run("python3 -c 'import nino_demo; assert nino_demo.VALUE==4921; from pathlib import Path; assert Path(\"/data/素材.bin\").read_bytes()==bytes(range(256))*5121'")
        run("python3 -c 'import sqlite3; c=sqlite3.connect(\"/data/data.db\"); assert c.execute(\"select v from n\").fetchone()==(123,); c.close()'")
        assert pc("computer.restart",409,generation=restarted["generation"])["error"]=="save_first"
        run("""python3 -c 'import os; f=os.statvfs("/data"); assert f.f_blocks*f.f_frsize==16777216'""")
        run('echo dirty >/data/new')
        stop()
        pc("session.discard",confirm=name)
        until(ready)
        start()
        run("test ! -f /data/new && test -e /data/data.db")
        stop()
        pc("session.discard",confirm=name)
        until(ready)
        pc("computer.delete",confirm=name)
        until(lambda:get()["state"]=="deleted")
        assert get()["drive_bytes"]==0
        return dict(test="linux-home",runtime="runc",capacityMiB=8,binaryBytes=1310976,
                    checkpointMs=saving,restoreToTerminalMs=restoring,checkpointBytes=prior["drive_bytes"],
                    moduleRestored=True,sqliteRestored=True,unicodeBinaryRestored=True,quotaEnforced=True,
                    privateHomeExcluded=True,discardAtomic=True,saveFailedSafely=True,deleted=True,
                    staleRejected=True,upgradeMiB=16,upgradePreserved=True,restartPreserved=True,shrinkDenied=True)
    finally:
        stop()
        state=pc("computer.get",(200,404))
        if state.get("state") not in (None,"deleted"):
            if state["owner_mode"]:
                pc("session.discard",confirm=name)
            pc("computer.delete",confirm=name)
            until(lambda:get()["state"]=="deleted")


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
