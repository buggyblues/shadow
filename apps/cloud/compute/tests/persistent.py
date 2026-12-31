"""Private VM recovery test. Needs the normal disposable native fixture and websocket-client.
Only the fixture supervisor's verified service children may be interrupted.
"""
import json
import os
import secrets
import time
from urllib.error import URLError
from continuity import checked_child
from native import home, run
from sessions import connect, rpc, until, wait_text


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE") == "1"
    assert (home/"test-only").read_bytes() == (home/"instance").read_bytes()
    assert run("cluster","status")["placed"] == 0
    name="continuous-"+secrets.token_hex(5)
    current=None
    marker=11021

    def pc(op, expected=200, **fields):
        return rpc(op,expected,computer=name,**fields)

    def get():
        return pc("computer.get")

    def wait(check, seconds=48):
        def ready():
            try:
                row=get()
                return row if check(row) else None
            except (URLError, ConnectionError, TimeoutError):
                return None
        return until(ready,seconds)

    def reopen():
        nonlocal current
        current=connect(pc("session.open",mode="terminal",columns=130,rows=30))
        wait_text(current,b"work")

    def close():
        nonlocal current
        if current:
            current.close()
            current=None

    def terminal(command):
        nonlocal marker
        marker+=23
        current.send_binary((command+" && echo $((30000+"+str(marker)+"))\r").encode())
        wait_text(current,str(30000+marker).encode())

    def active(row):
        return row["state"]=="ready" and row["online"]

    def newer(row):
        return wait(lambda c: c["workspace_state"]=="live" and c["saved_at"] and
                    c["saved_at"]!=row["saved_at"] and not c["issue"],65)

    def recover(role):
        previous=run("nodes","list")["items"][0]["epoch"]
        start=time.monotonic()
        pid=checked_child(role,terminate=True)
        def again():
            try:
                replacement=checked_child(role)
                if not replacement or pid==replacement:
                    return
                remote=run("nodes","list")["items"][0]
                if remote["online"] and remote["epoch"]>previous and active(get()):
                    return True
            except (FileNotFoundError,RuntimeError,ConnectionError,URLError,TimeoutError):
                pass
        until(again,28)
        return round(1000*(time.monotonic()-start))

    try:
        created=pc("computer.create",runtime="runc",preset="terminal",storageMiB=8,mem=256)
        assert created["autosave_seconds"]==60 and not created["saved_at"]
        original=wait(active)
        gen=original["generation"]
        v=original["config_version"]
        assert pc("computer.autosave",400,everySeconds=2,version=v)["error"]=="invalid_configuration"
        configured=pc("computer.autosave",everySeconds=30,version=v)
        assert configured["config_version"]==v+1
        assert pc("computer.autosave",409,everySeconds=0,version=v)["error"]=="stale_version"
        pc("computer.hold")
        reopen()
        start=time.monotonic()
        terminal('test "$HOME" = /data')
        terminal('printf first > state.txt')
        terminal("""python3 -c 'import sqlite3; c=sqlite3.connect("/data/live.db"); c.execute("create table demo(n)"); c.execute("insert into demo values(7205)"); c.commit(); c.close()'""")
        terminal("""python3 -c 'open("/data/user.bin","wb").write(bytes(range(256))*8401)'""")
        # No file in either checkpoint tree is changing under the snapshot.
        # A background sleeper stores its own PID and a counter in ephemeral /tmp.
        terminal("""(while :; do echo tick >>/tmp/ticks; sleep 1; done) & echo $! >/tmp/worker.pid""")
        close()
        controller_ms=recover("controller")
        node_ms=recover("node")
        first=newer(original)
        auto_ms=round((time.monotonic()-start)*1000)
        assert first["drive_bytes"]>2*1024*1024 and first["drive_version"]>0
        assert first["generation"]==gen and first["revision"]==original["revision"]+1
        unchanged=newer(first)
        assert unchanged["drive_version"]==first["drive_version"] and unchanged["revision"]==first["revision"]
        reopen()
        terminal('kill -0 "$(cat /tmp/worker.pid)" && test "$(wc -l </tmp/ticks)" -gt 40')
        terminal('test "$(cat state.txt)" = first && printf next > state.txt')
        close()
        project=newer(unchanged)
        assert project["drive_version"]==first["drive_version"] and project["revision"]==first["revision"]+1
        reopen()
        terminal("ln -s live.db /data/reject-me")
        close()
        failed=wait(lambda c:c["issue"]=="unsupported_entry" and c["workspace_state"]=="live",65)
        assert failed["drive_version"]==project["drive_version"] and failed["saved_at"]==project["saved_at"]
        assert failed["revision"]==project["revision"]
        paused=pc("computer.autosave",everySeconds=0,version=v+1)
        assert not paused["autosave_due"] and not paused["autosave_seconds"]
        # Confirm destruction of only the disposable guest and its unsaved link.
        pc("session.discard",confirm=name)
        recovered=wait(lambda x:active(x) and not x["owner_mode"] and x["generation"]>gen)
        assert recovered["drive_version"]==project["drive_version"]
        before=time.monotonic()
        pc("computer.hold")
        reopen()
        terminal('test "$(cat state.txt)" = next && test ! -e /tmp/ticks && test ! -L /data/reject-me')
        terminal("""python3 -c 'import sqlite3; assert sqlite3.connect("/data/live.db").execute("select n from demo").fetchone()==(7205,); assert open("/data/user.bin","rb").read()==bytes(range(256))*8401'""")
        restored_ms=round(1000*(time.monotonic()-before))
        close()
        pc("computer.release")
        wait(lambda x:active(x) and not x["owner_mode"],60)
        pc("computer.delete",confirm=name)
        wait(lambda x:x["state"]=="deleted")
        return dict(test="persistent",runtime="runc",autosaveSeconds=30,firstCommitMs=auto_ms,
                    controllerRecoveryMs=controller_ms,nodeRecoveryMs=node_ms,restoreAndVerifyMs=restored_ms,
                    savedBytes=first["drive_bytes"],detachedTicksOver40=True,processSurvivedServiceRestarts=True,
                    authorizationVersioned=True,sameGuest=True,unchangedRevisionStable=True,homeReused=True,
                    failedSavePreserved=True,disableSupported=True,sqliteAndBinaryVerified=True,ephemeralProcessGone=True,deleted=True)
    finally:
        close()
        item=pc("computer.get",(200,404))
        if item.get("state") not in (None,"deleted"):
            if item["owner_mode"]:
                pc("session.discard",confirm=name)
                wait(lambda r:r["workspace_state"]=="idle" and r["state"]!="removing")
            pc("computer.delete",confirm=name)
            wait(lambda x:x["state"]=="deleted")


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
