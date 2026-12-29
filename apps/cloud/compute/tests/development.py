"""A real disk-backed Linux terminal. Use only an idle dedicated test cluster.
NINOID_DISK_TEST_MIB controls actual writes. The fixture checks headroom first.
"""
import json
import os
import secrets
import shutil
import subprocess
import time
import sys

from native import home, instance, run
from sessions import connect, rpc, until, wait_text


def elapsed(t):
    return round((time.monotonic()-t)*1000)


def inventory():
    # Ask only for the fixture's own development volumes, never mount them.
    result=subprocess.run(["docker","volume","ls","--filter","label=ninoid.compute="+instance,
                           "--filter","label=ninoid.kind=linux-home-v1","--format","{{.Name}}"],
                           capture_output=True,text=True,timeout=8,check=True)
    return set(result.stdout.splitlines())


class Machine:
    def __init__(self, name):
        self.name=name
        self.stream=None
        self.marker=120032

    def send(self, op, expected=200, **fields):
        return rpc(op,expected,computer=self.name,**fields)

    def get(self):
        row=self.send("computer.get")
        assert not set(row)&{"disk_key","disk_node","disk_initialized","cid","node"}
        return row

    def wait(self, condition, timeout=38):
        def test():
            x=self.get()
            if x["state"]=="failed":
                raise RuntimeError(x.get("issue"))
            return x if condition(x) else None
        return until(test,timeout)

    def ready(self, after=0):
        return self.wait(lambda x: x["online"] and x["state"]=="ready" and x["generation"]>after)

    def attach(self):
        self.send("computer.hold")
        self.stream=connect(self.send("session.open",mode="terminal",columns=152,rows=32))
        self.stream.settimeout(75)
        wait_text(self.stream,b"work")

    def cmd(self, command):
        # A pasted command is echoed by the PTY. Match only a calculated receipt.
        self.marker+=69
        print('checking', self.marker, file=sys.stderr,flush=True)
        start=time.monotonic()
        receipt=b"pass-"+str(self.marker+712901).encode()
        failed=b"fail-"+str(self.marker+712901).encode()
        command="( "+command+" ) && echo pass-$((712901+"+str(self.marker)+")) || echo fail-$((712901+"+str(self.marker)+"))"
        self.stream.send_binary((command+"\r").encode())
        reply=b""
        while receipt not in reply:
            if time.monotonic()-start>75:
                raise TimeoutError(f"Terminal marker {self.marker} expired")
            data=self.stream.recv()
            assert data and isinstance(data,bytes)
            reply+=data
            assert len(reply)<100000
            if failed in reply or b'event not found' in reply:
                # Keep terminal contents private. Only surface synthetic
                # line numbers and exception types from the exercise itself.
                import re
                lines=re.findall(br'File "([^"]{1,120}check\.py)", line ([0-9]{1,4})',reply)
                failures=re.findall(br'\b(AssertionError|OperationalError|IntegrityError|RuntimeError|NameError|FileNotFoundError)\b',reply)
                raise RuntimeError("Terminal assertion failed at marker "+str(self.marker)
                        +", checks "+str([int(n) for _,n in lines])+", errors "+str([s.decode() for s in failures]))
        return elapsed(start)

    def disconnect(self):
        if self.stream:
            self.stream.close()
            self.stream=None

    def release(self):
        self.disconnect()
        old=self.get()["generation"]
        self.send("computer.release")
        return self.ready(old)

    def delete(self):
        self.disconnect()
        row=self.send("computer.get",(200,404))
        if row.get("state") in (None,"deleted"):
            return
        if row["owner_mode"]:
            self.send("session.discard",confirm=self.name)
            self.wait(lambda r:r["workspace_state"]=="idle" and r["state"]!="removing")
        self.send("computer.delete",confirm=self.name)
        self.wait(lambda r:r["state"]=="deleted")


def guard():
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    assert run("cluster","status")["placed"]==0
    assert json.loads((home/"node.json").read_text()).get("disk_tenant")=="local"
    options=rpc("computer.options")
    option=next(item for item in options["items"] if item["preset"]=="development")
    assert all(not x["drive"] and x["runtime"]=="runc" and
               all(not p["storageMiB"] for p in x["plans"]) for x in option["choices"])
    assert "local-disk" in option["requires"]


def exercise():
    guard()
    written=int(os.environ.get("NINOID_DISK_TEST_MIB","32"))
    assert 1<=written<=2048
    assert shutil.disk_usage(home).free>(written+8192)*2**20
    first=Machine("disk-"+secrets.token_hex(4))
    second=Machine("other-"+secrets.token_hex(4))
    expected=inventory()
    receipt=dict(test="development",runtime="runc",storage="local-volume",payloadMiB=written)
    try:
        start=time.monotonic()
        first.send("computer.create",preset="development",runtime="runc")
        ready=first.ready()
        assert ready["home"]=="local" and not ready["storage_mib"]
        receipt.update(guestReadyMs=elapsed(start),guestMiB=ready["mem"])
        assert first.send("computer.create",preset="development",runtime="runc")["id"]==ready["id"]
        assert first.send("computer.create",409,preset="terminal",runtime="runc")["error"]=="conflict"
        active=inventory()-expected
        assert len(active)==1
        first.attach()
        first.cmd('test "$HOME" = /workspace && test "$(id -u)" = 1000 && test ! -S /var/run/docker.sock && test ! -w /usr && test ! -w /etc')
        first.cmd('cd "$HOME" && test "$(stat -c %a .)" = 700 && mkdir -p .local/bin && printf "\\043\\041/bin/sh\\necho tools-v3\\n" >.local/bin/hello && chmod 700 .local/bin/hello && test "$("$HOME/.local/bin/hello")" = tools-v3')
        receipt["venvMs"]=first.cmd('cd "$HOME" && python3 -m venv --without-pip venv && venv/bin/python -c \'import sys;assert sys.prefix=="/workspace/venv"\'')
        first.cmd('cd "$HOME" && venv/bin/python -c \'import sqlite3; c=sqlite3.connect("notes.db"); c.execute("create table messages(txt text)"); c.execute("insert into messages values (?)",("Linux 持久化",)); c.commit(); c.close()\'')
        first.cmd('cd "$HOME" && git init -q repo && cd repo && echo first > project && git add project && git -c user.name=Test -c user.email=lab@example.invalid commit -qm first')
        first.cmd('test "$(df -Pm "$HOME" | tail -1 | awk \'{print $4}\')" -gt '+str(written+8192))
        # No sparse file, no external downloads. The stream repeats a 1 MiB generated block.
        receipt["writeAndFsyncMs"]=first.cmd('cd "$HOME" && python3 -c \'import os; f=open("large.bin","wb",0); data=os.urandom(1048576); assert all(f.write(data)==len(data) for _ in range('+str(written)+')); os.fsync(f.fileno()); f.close()\'')
        receipt["hashMs"]=first.cmd('cd "$HOME" && test "$(stat -c %s large.bin)" = '+str(written*2**20)+' && test "$((512*$(stat -c %b large.bin)))" -ge '+str(written*2**20)+' && sha256sum large.bin > manifest && sync -f .')
        start=time.monotonic()
        recreated=first.release()
        receipt.update(releaseAndReplaceMs=elapsed(start),sameVolumeAfterReplace=inventory()==expected|active)
        assert recreated["generation"]>ready["generation"] and receipt["sameVolumeAfterReplace"]
        first.send("computer.sleep")
        first.wait(lambda r:r["state"]=="sleeping")
        assert inventory()==expected|active
        second.send("computer.create",preset="development",runtime="runc")
        second.ready()
        second.attach()
        second.cmd('test "$HOME" = /workspace && test ! -e "$HOME/manifest" && test ! -e "$HOME/large.bin" && test ! -d "$HOME/venv" && echo second > "$HOME/other"')
        second.disconnect()
        assert len(inventory()-expected)==2
        second.delete()
        assert inventory()==expected|active
        start=time.monotonic()
        first.send("computer.start")
        first.ready(recreated["generation"])
        receipt["wakeMs"]=elapsed(start)
        first.attach()
        first.cmd('cd "$HOME" && test ! -e other && test "$("$HOME/.local/bin/hello")" = tools-v3 && test "$(git -C repo log -1 --pretty=%s)" = first')
        first.cmd('cd "$HOME" && venv/bin/python -c \'import sqlite3; c=sqlite3.connect("notes.db"); assert c.execute("pragma integrity_check").fetchone()==("ok",); assert c.execute("select txt from messages").fetchone()==("Linux 持久化",)\'')
        receipt["verifyMs"]=first.cmd('cd "$HOME" && sha256sum -c manifest')
        first.release()
        first.send("computer.sleep")
        first.wait(lambda r:r["state"]=="sleeping")
        first.delete()
        assert inventory()==expected
        assert first.get()["home"]=="none"
        receipt.update(diskBacked=True,privatePermissions=True,virtualEnvironment=True,gitHistory=True,
                       sqliteUnicode=True,nonSparse=True,contentVerified=True,otherHomeIsolated=True,
                       executablePreserved=True,deleteWhileSleeping=True,noVolumeLeak=True)
        return receipt
    finally:
        second.delete()
        first.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
