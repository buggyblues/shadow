"""Exercise all products while restarting ONLY the checked disposable supervisor's children.
The two user programs deliberately exit on dedicated requests. No host restart.
"""
import base64
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import secrets
import signal
import time
from urllib.error import URLError

from native import home, http, run, until, wait_for_empty_cluster
from hosting import APP, BOT

app_source = APP.replace("body=('Hello", "if self.path=='/exit': os._exit(4)\n        body=('Hello")
bot_source = BOT.replace("    state=e", """    if e["text"]=="exit":
        import time
        time.sleep(.6)
        raise SystemExit(4)
    state=e""")
case = "trial-" + secrets.token_hex(5)
other = "outside-" + secrets.token_hex(5)
bot, app, pc = "notebook", "demo", "edit"
summary = {"test":"continuity","runtime":"runc"}


def call(op, expected=200, profile=case, **fields):
    return http(profile, dict(op=op, **fields), expected)


def checked_child(role, terminate=False):
    assert role in ("node", "scheduler", "controller")
    binary = Path(os.environ["NINOID_CLOUD_BIN"]).resolve(strict=True)
    supervisor = int((home / "cloud.pid").read_text())
    parent = Path("/proc") / str(supervisor)
    assert (parent / "exe").resolve(strict=True) == binary
    assert (parent / "cwd").resolve(strict=True) == home.resolve()
    assert (parent / "cmdline").read_bytes().endswith(b"service\0serve\0")
    children = (parent / "task" / str(supervisor) / "children").read_text().split()
    matches=[]
    for child in children:
        path=Path("/proc") / child
        if (path / "cmdline").read_bytes().split(b"\0")[1:] == [
                b"--home", b".", b"service", role.encode(), b""]:
            matches.append(path)
    if not matches and not terminate:
        return None
    child, = matches
    handle = os.pidfd_open(int(child.name))
    try:
        assert (child/"exe").resolve(strict=True)==binary
        assert (child/"cwd").resolve(strict=True)==home.resolve()
        assert (child/"cmdline").read_bytes().endswith(b"service\0"+role.encode()+b"\0")
        assert child.name in (parent/"task"/str(supervisor)/"children").read_text().split()
        if terminate:
            signal.pidfd_send_signal(handle,signal.SIGTERM)
        return int(child.name)
    finally:
        os.close(handle)


def live(kind,name, restart=0, version=1):
    row=call(kind+".get",name=name)
    x=row.get("active")
    if row["ready"] and x["version"]==version and x["restarts"]>=restart:
        return x
    if row["latest"]["state"]=="failed":
        raise AssertionError((kind,row["latest"]["issue"]))


def fetch(path,version=1):
    reply=call("app.request",name=app,path=path)
    assert reply["status"]==200 and reply["version"]==version
    assert base64.b64decode(reply["data"])==("Hello "+path).encode()
    return True


def current(key):
    x=call("bot.receipt",name=bot,key=key)
    return x if x["state"] not in ("queued","running") else None


def send(key,text):
    return call("bot.send",name=bot,session="one",key=key,text=text)


def event(key,n):
    ack=send(key,key)
    record=until(lambda:current(key))
    assert record["id"]==ack["id"] and record["reply"]==f"{n} {key}",record["state"]


def computer(op,**fields):
    return call("computer."+op,computer=pc,**fields)


def deploy(kind,source,key="publish",version=0,expected=200):
    return call(kind+".deploy",expected,name=app if kind=="app" else bot,entry="main.py",key=key,
                files={"main.py":source},version=version,runtime="runc",cpu=250,mem=128)


def rollout():
    with ThreadPoolExecutor(2) as pool:
        results=list(pool.map(lambda k:deploy("app",app_source,k,1,(200,409)),("next1","next2")))
    assert sorted(x.get("error","ok") for x in results)==["ok","stale_version"]
    ready=until(lambda:live("app",app,version=2))
    assert ready["ready"] and fetch("/next",2)
    summary["versionCompareAndSwap"]=True


def restart(role):
    old=run("nodes","list")["items"][0]["epoch"]
    start=time.monotonic()
    pid=checked_child(role, terminate=True)
    after_exit=None

    def restored():
        nonlocal after_exit
        if Path(f"/proc/{pid}").exists():
            return
        try:
            new_pid=checked_child(role)
            if not new_pid or new_pid==pid:
                return
            rows=http("admin",{"op":"node.list"},(200,503)).get("items")
            if (not rows or not rows[0]["online"] or
                    (role!="scheduler" and rows[0]["epoch"]<=old)):
                return
            if role=="scheduler":
                now=run("cluster","status")
                if after_exit is None:
                    after_exit=now["tick"]
                    return
                if not now["schedulerOnline"] or now["tick"]==after_exit:
                    return
                summary["newSchedulerTick"]=True
            if not (live("app",app) and live("bot",bot) and computer("get")["online"]):
                return
            return fetch("/"+role)
        except (ConnectionError,TimeoutError,URLError,RuntimeError,KeyError,FileNotFoundError,ProcessLookupError):
            return
    until(restored,35)
    summary[role+"TrafficMs"]=round(1000*(time.monotonic()-start))


def exercise():
    wait_for_empty_cluster()
    assert hasattr(os,"pidfd_open") and hasattr(signal,"pidfd_send_signal")
    run("project","issue","local",case,"--save",case)
    run("tenant","put",other)
    run("project","issue",other,case,"--save",other)
    paused=False
    try:
        deploy("app",app_source)
        deploy("bot",bot_source)
        computer("create",runtime="runc",cpu=500,mem=256)
        a=until(lambda:live("app",app))
        b=until(lambda:live("bot",bot))
        until(lambda:computer("get")["online"])
        assert run("cluster","status")["placed"]==3
        assert len(call("computer.list")["items"])==1
        event("before",1)
        for op,fields,status in [
            ("app.request",dict(name=app,path="/"),503),
            ("app.logs",dict(name=app),404),
            ("bot.send",dict(name=bot,session="one",key="before",text="before"),404),
            ("bot.receipt",dict(name=bot,key="before"),404),
            ("session.open",dict(computer=pc,mode="terminal"),404),
        ]:
            assert call(op,status,profile=other,**fields)["error"] in ("offline","not_found")
        assert not call("app.list",profile=other)["items"]
        assert not call("bot.list",profile=other)["items"]
        summary["tenantIsolation"]=True
        assert computer("hold")["owner_mode"]
        event("held",2)
        fetch("/held")
        computer("release")
        run("cluster","pause")
        paused=True
        message=send("across","queued")
        assert message["state"]=="queued"
        for role in ("scheduler","node","controller"):
            restart(role)
            assert send("across","queued")["id"]==message["id"]
        run("cluster","resume")
        paused=False
        assert until(lambda:current("across"))["reply"]=="3 queued"
        assert live("app",app)["generation"]==a["generation"]
        assert live("bot",bot)["generation"]==b["generation"]
        summary["queuedAcrossRestarts"]=summary["sameInstances"]=True
        start=time.monotonic()
        call("app.request",503,name=app,path="/exit")
        repaired=until(lambda:live("app",app,1))
        fetch("/back")
        assert repaired["generation"]>a["generation"]
        summary["appRecoveryMs"]=round((time.monotonic()-start)*1000)
        start=time.monotonic()
        lost=send("crash","exit")
        next_turn=send("queued-after","back")
        assert next_turn["id"]!=lost["id"]
        assert until(lambda:current("crash"))["state"]=="unknown"
        assert until(lambda:current("queued-after"))["reply"]=="4 back"
        assert send("crash","exit")["id"]==lost["id"]
        assert live("bot",bot,1)["generation"]>b["generation"]
        summary["botRecoveryMs"]=round((time.monotonic()-start)*1000)
        summary["unknownNotReplayed"]=summary["sessionRecovered"]=True
        computer("sleep")
        until(lambda:computer("get")["state"]=="sleeping")
        event("asleep",5)
        fetch("/asleep")
        computer("delete",confirm=pc)
        until(lambda:computer("get")["state"]=="deleted")
        fetch("/deleted")
        event("deleted",6)
        summary["noComputerDependency"]=True
        rollout()
        run("project","revoke","local",case)
        for op,fields in [("bot.receipt",dict(name=bot,key="deleted")),("app.request",dict(name=app,path="/")),
                          ("bot.send",dict(name=bot,key="new",text="new",session="one"))]:
            assert call(op,403,**fields)["error"]=="denied"
        wait_for_empty_cluster()
        summary["revocationReclaimed"]=True
    finally:
        if paused:
            run("cluster","resume")
        if call("whoami",(200,403)).get("role")=="project":
            run("project","revoke","local",case)
        run("project","revoke",other,case)
        run("tenant","disable",other)
    return summary


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
