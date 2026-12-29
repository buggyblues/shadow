"""Exercise optional Linux templates. Needs a disposable project, Blender image and project CLI tunnel."""
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import struct
import time
from sessions import connect, rpc, until, wait_text


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE") == "1"
    result = {"test": "scenarios", "runtime": "runc"}
    tag = secrets.token_hex(4)
    room = "room-" + tag
    render = "orbit-" + tag
    allocated = []
    def ready(name):
        c = rpc("computer.get", computer=name)
        return c if c["online"] and c["state"] == "ready" and not c["owner_mode"] else None
    def create(name, preset):
        rpc("computer.create", computer=name, runtime="runc", preset=preset, storageMiB=16)
        allocated.append(name)
        return until(lambda:ready(name))
    def remove(name):
        v=rpc("computer.get",computer=name)
        if v["owner_mode"]:
            rpc("session.discard", computer=name, confirm=name)
        if v["state"] != "deleted":
            rpc("computer.delete", computer=name, confirm=name)
            until(lambda:rpc("computer.get",computer=name)["state"]=="deleted")
        allocated.remove(name)
    def shell(name, command):
        rpc("computer.hold",computer=name)
        ws = connect(rpc("session.open", computer=name, mode="terminal", columns=145, rows=30))
        try:
            wait_text(ws,b"work")
            start=time.monotonic()
            ws.send_binary((command+" && echo $((47271+822)) || echo $((17771+222))\r").encode())
            buf=b""
            ws.settimeout(40)
            while b"48093" not in buf:
                data=ws.recv()
                assert data, "closed terminal"
                buf+=data
                assert b"17993" not in buf and len(buf)<100000,buf[-380:]
            result[name.split("-")[0]+"CommandMs"]=round(1000*(time.monotonic()-start))
            return buf
        finally:
            ws.close()
    def release(name):
        rpc("computer.release",computer=name)
        def complete():
            c=rpc("computer.get",computer=name)
            if c["owner_mode"] and c["workspace_state"]=="live":
                assert not c["issue"], c["issue"]
            return c if c["online"] and not c["owner_mode"] else None
        return until(complete, 45)
    def request(path, body=None, expected=200, form=False):
        q = {"path":path, "name":room}
        if body is not None:
            text=body if form else json.dumps(body)
            q.update(method="POST",data=base64.b64encode(text.encode()).decode(),
                     contentType="application/x-www-form-urlencoded" if form else "application/json")
        res=rpc("app.request",**q)
        assert res["status"]==expected, res["status"]
        return base64.b64decode(res["data"])
    try:
        options=rpc("computer.options")
        assert {"render","game"} <= set(i["preset"] for i in options["items"])
        assert "blender" in create(render,"render")["requirements"]
        out=shell(render,"blender -b -t 1 --factory-startup --python-exit-code 1 -P scene.py")
        assert b"NINOID_RENDER_OK" in out
        release(render)
        job=rpc("task.submit",computer=render,tool="file.get",input={"name":"orbit.png"},key="orbit-"+tag)
        def done():
            j=rpc("task.get",id=job["id"])
            return j if j["state"] not in ("queued","running") else None
        data=until(done)["result"]
        png=base64.b64decode(data["data"],validate=True)
        assert png[:8]==b"\x89PNG\r\n\x1a\n" and struct.unpack(">II",png[16:24])==(256,144)
        assert hashlib.sha256(png).hexdigest()==data["sha256"]
        if path:=os.environ.get("NINOID_TEST_RENDER"):
            with Path(path).open("xb") as f:
                f.write(png)
        result.update(renderBytes=len(png),renderVerified=True,renderReturned=True)
        remove(render)
        assert "python" in create(room,"game")["requirements"]
        assert b"NINOID_ROOM_OK" in shell(room,"python3 room.py --check")
        release(room)
        source=rpc("snapshot.create",computer=room,snapshot="stable")["snapshot"]
        assert source["paths"]==["room.py"]
        rpc("app.publish",name=room,version=0,runtime="runc",key="start-"+tag,
            computer=room,snapshotId=source["id"],entry="room.py",include=[])
        until(lambda:rpc("app.get",name=room)["ready"])
        assert b"Reach 21" in request("/")
        assert json.loads(request("/move",{"turn":0,"step":2}))["total"]==2
        assert json.loads(request("/move",{"turn":0,"step":2},409))["total"]==2
        remove(room)
        assert json.loads(request("/round"))["turn"]==1
        assert b"5 / 21" in request("/turn","turn=1&step=3",form=True)
        assert json.loads(request("/round"))["total"]==5
        result.update(snapshotToService=True,afterComputerDeleted=True,duplicateTurnRejected=True,
                      htmlForm=True,privateHttp=True)
        return result
    finally:
        app=rpc("app.get",(200,404),name=room)
        if "version" in app:
            rpc("app.stop",name=room,version=app["version"],confirm=room)
        for name in list(allocated):
            remove(name)


if __name__ == "__main__":
    print(json.dumps(exercise(),separators=(",",":")))
