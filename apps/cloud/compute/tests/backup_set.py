"""Portable private cluster backups with an executable development home.
Requires two new directories in an explicitly disposable *empty* test root.
Never stops, reconfigures or reads an existing cloud home.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time


bounded=bool(os.environ.get("NINOID_DISK_POOL"))
payload_mib=32 if bounded else 128

def ms(start):
    return round((time.monotonic()-start)*1000)


def inside(operation):
    from development import Machine, guard, inventory
    from native import project

    guard()
    pc=Machine("backup-lab")
    if operation=="prepare":
        assert not inventory()
        pc.send("computer.create",runtime="runc",preset="development")
        pc.ready()
        pc.attach()
        pc.cmd('cd "$HOME" && python3 -m venv --without-pip env')
        pc.cmd(f'cd "$HOME" && env/bin/python -c \'import sqlite3,os;c=sqlite3.connect("demo.db");c.execute("create table test(v text)");c.execute("insert into test values (?)",("backed-up 归档",));c.commit();c.close();f=open("large.bin","wb");b=os.urandom(1048576);[f.write(b) for _ in range({payload_mib})];f.close()\'')
        pc.cmd('cd "$HOME" && printf "echo restored\\n" > run && chmod 700 run && sha256sum large.bin > manifest')
        pc.cmd('printf ready > project-result')
        pc.release()
        pc.send("computer.sleep")
        pc.wait(lambda x:x["state"]=="sleeping")
        assert len(inventory())==1
    elif operation=="check":
        assert len(inventory())==1
        assert pc.get()["state"]=="sleeping"
        pc.send("computer.start")
        pc.ready()
        if bounded:
            pc.wait(lambda x:(x.get("homeUsage") or {}).get("usedBytes",0)>=payload_mib*2**20)
            meter=pc.get()["homeUsage"]
            assert meter["limitBytes"]>=payload_mib*2**20 and meter["usedInodes"]<meter["limitInodes"]
        pc.attach()
        pc.cmd('test "$(cat project-result)" = ready && cd "$HOME" && test -x run && test "$(./run)" = restored && sha256sum -c manifest')
        pc.cmd('cd "$HOME" && test -L env/bin/python && env/bin/python -c \'import sqlite3;c=sqlite3.connect("demo.db");assert c.execute("pragma integrity_check").fetchone()==("ok",);assert c.execute("select v from test").fetchone()==("backed-up 归档",)\'')
        pc.release()
        pc.delete()
        assert not inventory()
    elif operation=="discard-source":
        assert pc.get()["state"]=="sleeping"
        project("computer","delete",pc.name,"--confirm",pc.name,"--wait")
        assert not inventory()
    else:
        raise ValueError("unsupported test phase")


def drill():
    assert os.environ["NINOID_TEST_DISPOSABLE"]=="1"
    root=Path(os.environ["NINOID_TEST_RECOVERY"])
    assert root.is_absolute() and not root.exists() and not root.is_symlink()
    assert shutil.disk_usage(root.parent).free>(2 if bounded else 8)*2**30
    if bounded:
        first_pool=os.environ["NINOID_DISK_POOL"]
        second_pool=os.environ["NINOID_TEST_RESTORE_POOL"]
        assert first_pool!=second_pool
    root.mkdir(mode=0o700)
    source,target=root/"source",root/"target"
    archive=root/"set"
    receipt=dict(test="backup-set",payloadMiB=payload_mib,homes=1)

    def call(directory,*args,check=True,read=False):
        command=["./cloud",*(["--json"] if read else []),*map(str,args)]
        result=subprocess.run(command,env={**os.environ,"NINOID_CLOUD_HOME":str(directory)},
                              stdout=subprocess.PIPE,timeout=180,check=check)
        if not check:
            assert result.returncode!=0
        if read:
            return json.loads(result.stdout)

    def mark(d):
        assert d.parent==root and not d.is_symlink()
        data=(d/"instance").read_bytes()
        assert data.startswith(b"nc-")
        (d/"test-only").write_bytes(data)

    def phase(d,name):
        subprocess.run([sys.executable,__file__,name],env={**os.environ,"NINOID_CLOUD_HOME":str(d)},
                       check=True,timeout=150)

    def stopped(d):
        assert (d/"instance").read_bytes()==(d/"test-only").read_bytes() and d in (source,target)
        call(d,"down")

    def dispose(d):
        assert d in (source,target)
        subprocess.run(["bash","tools/dispose-test.sh","--confirm",(d/"instance").read_text().strip()],
                       env={**os.environ,"NINOID_CLOUD_HOME":str(d)},stdout=subprocess.DEVNULL,check=True,timeout=40)

    os.umask(0o077)
    os.environ["NINOID_TRUSTED_LOCAL_DISK"]="1"
    call(source,"init","backup-lab",0,os.environ["NINOID_TEST_IMAGE"])
    mark(source)
    call(source,"up")
    call(source,"tenant","put","local","--pool","private","--allow-runc",
         "--cpu","1400","--mem","512","--machines","3","--pending","8")
    image=json.loads((source/"node.json").read_text())["image"]
    phase(source,"prepare")
    stopped(source)
    call(source,"backup",root/"not-a-full-backup.dump",check=False)
    start=time.monotonic()
    call(source,"backup-set",archive)
    receipt["offlineBackupMs"]=ms(start)
    info=call(source,"verify-set",archive,read=True)
    assert info["verified"] and info["disks"]==1 and info["diskArchiveBytes"]>=payload_mib*2**20
    assert info["projectQuotas"]==bounded
    if bounded:
        call(root/"wrong","restore-set",archive,image,check=False)
        os.environ.pop("NINOID_DISK_POOL")
        call(root/"unlimited","restore-set",archive,image,check=False)
        assert not (root/"wrong").exists() and not (root/"unlimited").exists()
        receipt.update(samePoolRefused=True,quotaDowngradeRefused=True,
                       sourceFs=call(source,"disk-pool","check",first_pool,read=True)["filesystem"],
                       targetFs=call(target,"disk-pool","check",second_pool,read=True)["filesystem"])
        os.environ["NINOID_DISK_POOL"]=second_pool
    receipt.update(diskArchiveBytes=info["diskArchiveBytes"],dbBytes=info["databaseBytes"])
    payload,=archive.glob("home-*.tar")
    # Flip one byte of the test's own tar file. Integrity verification must fail
    # before any database or volume is created, then undo the single test write.
    with payload.open("r+b") as f:
        a=f.read(1)
        f.seek(0)
        f.write(bytes([a[0]^1]))
        f.flush()
        call(root/"bad","restore-set",archive,image,check=False)
        assert not (root/"bad").exists()
        f.seek(0)
        f.write(a)
    start=time.monotonic()
    call(target,"restore-set",archive,image)
    receipt["offlineRestoreMs"]=ms(start)
    mark(target)
    assert (source/"instance").read_text()!=(target/"instance").read_text()
    call(target,"up")
    state=call(target,"cluster","status",read=True)
    assert state["paused"] and state["nodes"]==0 and state["placed"]==0
    assert all(not p["enabled"] for p in call(target,"project","list",read=True)["items"])
    call(target,"nodes","put","vm1","--rotate","--tenant","local","--pool","private","--runtimes","runc")
    call(target,"nodes","resume","vm1")
    call(target,"project","issue","local","demo","--save","demo")
    assert (source/"demo.token").read_bytes()!=(target/"demo.token").read_bytes()
    call(target,"service","configure-node","vm1","--image",image,"--runtimes","runc","--disk-tenant","local")
    stopped(target)
    call(target,"up")
    call(target,"cluster","resume")
    phase(target,"check")
    receipt["restoreThroughVerificationAndCleanupMs"]=ms(start)
    stopped(target)
    dispose(target)
    if bounded:
        os.environ["NINOID_DISK_POOL"]=first_pool
    call(source,"up")
    phase(source,"discard-source")
    stopped(source)
    dispose(source)
    receipt.update(incompleteBackupRefused=True,mismatchRejectedBeforeBootstrap=True,restorePaused=True,
                   separateIdentities=True,credentialsDisabled=True,credentialsRotated=True,
                   contentVerified=True,sqliteVerified=True,venvSymlinksVerified=True,
                   executableVerified=True,projectTreeVerified=True,disksCleaned=True,databasesCleaned=True)
    print(json.dumps(receipt,sort_keys=True))


if __name__=="__main__":
    if len(sys.argv)>1:
        inside(sys.argv[1])
    else:
        drill()
