"""Exercise real releases and durable turns in an explicitly disposable cluster."""
import base64
import json
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from native import http, until, project

BOT = """import sys, json
def write(**out):
    print(json.dumps(out),flush=True)
for line in sys.stdin:
    e=json.loads(line)
    if e['type']=='hello':
        write(type='ready',protocol=1)
        continue
    state=e['state']
    n=state.get('n',0)+1
    print("processed",n,file=sys.stderr,flush=True)
    write(id=e['id'],reply=str(n)+' '+e['text'],state={'n':n})
"""
APP = """from http.server import HTTPServer,BaseHTTPRequestHandler
import os
class Endpoint(BaseHTTPRequestHandler):
    def do_GET(self):
        body=('Hello '+self.path).encode()
        self.send_response(200)
        self.send_header('Content-Type','text/plain')
        self.send_header('Content-Length',str(len(body)))
        self.end_headers()
        self.wfile.write(body)
HTTPServer(('127.0.0.1',int(os.environ['PORT'])),Endpoint).serve_forever()
"""


def invoke(op, expected=200, profile="demo", **kw):
    return http(profile,dict(op=op,**kw),expected)


def status(kind, name, version, state, timeout=30):
    def done():
        record=invoke(kind+".get",name=name)
        if record["version"]!=version:
            return
        if record["latest"]["state"]==state and (state!="active" or record["ready"]):
            return record
        if record["latest"]["state"]=="failed" and state!="failed":
            raise AssertionError((name,record["latest"]["issue"]))
    return until(done,timeout=timeout)


def receipt(name, key):
    def done():
        current=invoke("bot.receipt",name=name,key=key)
        if current["state"] in ("failed","unknown","expired","cancelled"):
            raise AssertionError(current["state"])
        if current["state"]=="succeeded":
            return current
    return until(done)


def publish(kind,name,version,key,files,entry="main.py"):
    req=dict(name=name,version=version,key=key,files=files,entry=entry,runtime="runc",cpu=250,mem=128)
    result=invoke(kind+".deploy",**req)
    assert result["version"]==version+1
    assert invoke(kind+".deploy",**req)["replayed"]
    assert invoke(kind+".deploy",409,**dict(req,entry="other.py"))["error"]=="conflict"
    return result


def web(app, path, version, expected):
    result=invoke("app.request",name=app,path=path)
    assert result["version"]==version and result["status"]==200, result.get("status")
    assert base64.b64decode(result["data"]).decode()==expected


def exercise():
    test=secrets.token_hex(4)
    app="web-"+test
    bot="bot-"+test
    evidence={"test":"hosting","runtime":"runc"}
    initial=invoke("computer.list")
    for profile in ("node","admin"):
        assert invoke("bot.list",403,profile=profile)["error"]=="denied"
        assert invoke("app.list",403,profile=profile)["error"]=="denied"
    assert invoke("task.submit",403,computer=bot,tool="bot.turn",key="forged")["error"]=="tool_denied"
    assert invoke("app.deploy",400,name=app,version=0,entry="main.py",files={"../bad.py":APP},key="bad")["error"]=="invalid_release"
    evidence["principalIsolation"]=True
    try:
        wh=time.monotonic()
        publish("app",app,0,"first",{"main.py":APP})
        publish("bot",bot,0,"first",{"main.py":BOT})
        a=status("app",app,1,"active")
        b=status("bot",bot,1,"active")
        evidence["bothReadyMs"]=round((time.monotonic()-wh)*1000)
        assert a["active"]["sha256"]!=b["active"]["sha256"]
        assert invoke("computer.list")["items"]==initial["items"]
        assert invoke("computer.get",404,computer=app)["error"]=="not_found"
        evidence["noComputerRequired"]=True
        web(app,"/before",1,"Hello /before")
        assert invoke("app.request",403,profile="admin",name=app,path="/")["error"]=="denied"
        assert invoke("app.request",400,name=app,path="//unrelated.invalid")["error"]=="invalid_web_request"
        assert invoke("app.deploy",400,name=app,key="incomplete",version=0)["error"]=="invalid_request"
        assert invoke("app.deploy",409,name=app,key="stale",version=0,entry="main.py",files={"main.py":APP})["error"]=="stale_version"
        req=dict(name=bot,session="one",text="first",key="key1")
        with ThreadPoolExecutor(8) as ex:
            seen=list(ex.map(lambda _:invoke("bot.send",**req),range(8)))
        assert sum(x["replayed"] for x in seen)==7 and len({x["id"] for x in seen})==1
        first=receipt(bot,"key1")
        assert first["reply"]=="1 first" and first["version"]==1
        assert invoke("bot.send",409,**dict(req,text="changed"))["error"]=="conflict"
        evidence.update(sameKeyWriters=8,oneCommit=True)
        for i in range(8):
            invoke("bot.send",name=bot,key=f"q{i}",text="event",session=["one","two"][i%2])
        results=[receipt(bot,f"q{i}")["reply"] for i in range(8)]
        assert results==[str(i//2+(2 if i%2==0 else 1))+" event" for i in range(8)],results
        evidence["sessionIsolation"]=True
        publish("app",app,1,"fault",{"main.py":"raise SystemExit(7)\n"})
        lost=status("app",app,2,"failed")
        assert lost["ready"] and lost["active"]["version"]==1
        web(app,"/still-live",1,"Hello /still-live")
        evidence["failedUpdateKeepsTraffic"]=True
        publish("app",app,2,"third",{"index.html":"<h1>updated</h1>"},"index.html")
        assert status("app",app,3,"active")["active"]["version"]==3
        web(app,"/",3,"<h1>updated</h1>")
        undo=invoke("app.rollback",name=app,version=3,target=1,key="restore")
        assert undo["version"]==4 and undo["sha256"]==a["active"]["sha256"]
        assert status("app",app,4,"active")["latest"]["rolledBackFrom"]==1
        web(app,"/after",4,"Hello /after")
        evidence.update(appRollback=True,versions=4,realHttpAcrossReleases=True)
        publish("bot",bot,1,"new",{"main.py":BOT.replace("str(n)+' '","'v2 '+str(n)+' '")})
        status("bot",bot,2,"active")
        invoke("bot.send",**dict(req,key="after"))
        assert receipt(bot,"after")["reply"]=="v2 6 first"
        assert invoke("bot.send",**req)["id"]==first["id"]
        assert receipt(bot,"key1")["reply"]=="1 first"
        evidence["memoryAfterReplace"]=True
        assert invoke("bot.stop",409,name=bot,version=1,confirm=bot)["error"]=="stale_version"
        assert invoke("bot.stop",400,name=bot,version=2,confirm=app)["error"]=="confirmation_required"
        until(lambda: "processed" in invoke("bot.logs",name=bot)["logs"])
        evidence["scopedLogs"]=True
    finally:
        for kind,name in [("app",app),("bot",bot)]:
            record=invoke(kind+".get",(200,404),name=name)
            if "version" in record:
                invoke(kind+".stop",name=name,version=record["version"],confirm=name)
    assert invoke("bot.send",404,name=bot,key="after-stop",session="one",text="offline")["error"]=="not_found"
    assert receipt(bot,"key1")["reply"]=="1 first"
    evidence["stoppedRejectsNewMessages"]=True
    return evidence


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
