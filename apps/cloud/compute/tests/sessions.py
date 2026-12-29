"""TLS and WSS exercise. Use a disposable demo project over a local tunnel.
Requires Python websocket-client. No admin or node credentials are needed.
"""
import base64
import json
import os
from pathlib import Path
import secrets
import ssl
import struct
import time
import urllib.error
import urllib.request
import websocket

home=Path(os.environ["NINOID_CLOUD_HOME"])
address=(home/"address").read_text().strip()
assert address.startswith("127.0.0.1:")
origin="https://"+address
token=(home/"demo.token").read_text().strip()
cert=ssl.create_default_context(cafile=str(home/"cert.pem"))
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=cert))


def rpc(op, expected=200, **fields):
    req=urllib.request.Request(origin+"/api/compute/v1/request",json.dumps(dict(op=op,**fields)).encode(),
        {"Content-Type":"application/json","Authorization":"Bearer "+token})
    try:
        res=opener.open(req,timeout=10)
    except urllib.error.HTTPError as exc:
        res=exc
    with res:
        value=json.load(res)
        assert res.status in (expected if isinstance(expected,tuple) else (expected,)),(op,res.status,value.get("error"))
        return value


def until(fn,limit=25):
    end=time.monotonic()+limit
    while time.monotonic()<end:
        if result:=fn():
            return result
        time.sleep(.12)
    raise TimeoutError("condition not satisfied")


def connect(t,other_origin=False):
    assert t["protocol"]=="ninoid.session.v1" and t["path"]=="/api/compute/v1/session"
    return websocket.create_connection("wss://"+address+t["path"],timeout=10,
           subprotocols=[t["protocol"],"ticket."+t["ticket"]], origin="https://unrelated.invalid" if other_origin else origin,
           http_no_proxy=["127.0.0.1"],sslopt={"context":cert})


def reject(t,foreign=False):
    try:
        c=connect(t,foreign)
    except websocket.WebSocketBadStatusException as e:
        assert e.status_code==403
        return
    c.close()
    raise AssertionError("unexpected writer")


def wait_text(ws,needle):
    output=b""
    while needle not in output:
        data=ws.recv()
        assert isinstance(data,bytes) and data,"terminal closed"
        output+=data
        assert len(output)<100000,"excessive output"


def desktop(ws):
    data=bytearray()
    def read(n):
        while len(data)<n:
            more=ws.recv()
            assert isinstance(more,bytes) and more,"desktop ended"
            data.extend(more)
        result=bytes(data[:n])
        del data[:n]
        return result
    assert read(12).startswith(b"RFB 003.008")
    ws.send_binary(b"RFB 003.008\n")
    sec=read(read(1)[0])
    assert 1 in sec
    ws.send_binary(b"\x01")
    assert read(4)==bytes(4)
    ws.send_binary(b"\x01")
    width,height=struct.unpack(">HH",read(4))
    assert (width,height)==(1280,800)
    fmt=read(16)
    name=struct.unpack(">I",read(4))[0]
    assert name<1024
    read(name)
    ws.send_binary(struct.pack(">BBHi",2,0,1,0))
    ws.send_binary(struct.pack(">BBHHHH",3,0,0,0,128,128))
    assert read(1)==bytes(1)
    read(1)
    rects=struct.unpack(">H",read(2))[0]
    total=0
    for _ in range(rects):
        _,_,w,h,encoding=struct.unpack(">HHHHi",read(12))
        assert encoding==0
        n=w*h*fmt[0]//8
        assert 0<n<=4*128*128
        read(n)
        total+=n
    assert total>0
    return dict(width=width,height=height,regionBytes=total)


def exercise():
    name="desk-"+secrets.token_hex(4)
    def pc(op,expected=200,**kw):
        return rpc(op,expected,computer=name,**kw)
    def get():
        return pc("computer.get")
    def ready():
        x=get()
        return x if x["online"] and x["state"]=="ready" else None
    def tool(tool_name,**kw):
        job=pc("task.submit",tool=tool_name,key=secrets.token_hex(6),input=kw)
        def done():
            task=rpc("task.get",id=job["id"])
            if task["state"] in ("queued","running"):
                return
            assert task["state"]=="succeeded",task.get("issue")
            return task["result"]
        return until(done)
    current=None
    report={"test":"sessions"}
    try:
        pc("computer.create",runtime="runc",cpu=500,mem=384)
        first=until(ready)["generation"]
        tool("file.put",name="initial.txt",text="start-"+name)
        assert pc("session.open",409,mode="terminal")["error"]=="hold_required"
        pc("computer.hold")
        now=time.monotonic()
        ticket=pc("session.open",mode="terminal")
        reject(ticket,True)
        current=connect(ticket)
        wait_text(current,b"work")
        report["terminalReadyMs"]=round((time.monotonic()-now)*1000)
        reject(ticket)
        reject(pc("session.open",mode="desktop"))
        report.update(replayDenied=True,concurrentWriterDenied=True,originGate=True)
        current.send_binary(b"cat initial.txt\r")
        wait_text(current,("start-"+name).encode())
        current.send_binary(b"export MARK=6172; mkdir -p scene; echo draft > scene/take.txt; echo $((MARK+10))\r")
        wait_text(current,b"6182")
        current.close()
        time.sleep(.45)
        current=connect(pc("session.open",mode="terminal"))
        wait_text(current,b"work")
        current.send_binary(b"echo $((MARK+11))\r")
        wait_text(current,b"6183")
        report["processSurvivesDisconnect"]=True
        assert pc("computer.sleep",409)["error"]=="save_first"
        assert pc("task.submit",409,tool="file.list",key="denied")["error"]=="human_control"
        current.send_binary(b"ln -s initial.txt link; echo $((MARK+12))\r")
        wait_text(current,b"6184")
        pc("session.save")
        until(lambda:get()["issue"]=="unsupported_entry")
        report["invalidTreePreserved"]=True
        current.send_binary(b"unlink link; echo $((MARK+13))\r")
        wait_text(current,b"6185")
        pc("session.save")
        until(lambda:get()["workspace_state"]=="live" and get()["issue"] is None)
        report["checkpointed"]=True
        current.close()
        time.sleep(.45)
        now=time.monotonic()
        current=connect(pc("session.open",mode="desktop"))
        report.update(desktop(current))
        report["firstRectangleMs"]=round((time.monotonic()-now)*1000)
        pc("computer.release")
        until(lambda:ready() and not get()["owner_mode"] and get()["generation"]>first)
        try:
            while current.recv():
                pass
        except websocket.WebSocketTimeoutException:
            raise AssertionError("input survived release")
        except websocket.WebSocketConnectionClosedException:
            pass
        current.close()
        current=None
        report["releaseFenced"]=True
        pc("computer.sleep")
        until(lambda:get()["state"]=="sleeping")
        pc("computer.start")
        until(ready)
        data=tool("file.get",name="scene/take.txt")
        assert base64.b64decode(data["data"])==b"draft\n"
        report["persistedAfterSleep"]=True
        return report
    finally:
        if current:
            current.close()
        status=pc("computer.get",(200,404))
        if "state" in status:
            if status["owner_mode"]:
                pc("session.discard",confirm=name)
            pc("computer.delete",confirm=name)
            until(lambda:get()["state"]=="deleted")


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
