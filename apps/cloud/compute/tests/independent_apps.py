"""Two names, one source machine, exclusive grants and deletion in a disposable cluster."""
import base64
import json
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from hosting import invoke, status
from native import project, run


def exercise():
    tag = secrets.token_hex(5)
    a, b = 'album-' + tag, 'board-' + tag
    other = 'other-' + tag
    computer = 'source-' + tag
    secret = secrets.token_hex(14)
    code = """import fs from 'node:fs';
import http from 'node:http';
console.log(process.env.APP_MARKER);
http.createServer((req,res)=>{
 const ok=process.env.APP_MARKER && !fs.existsSync('board.html');
 res.end(ok ? 'isolated' : 'wrong')
}).listen(Number(process.env.PORT),'127.0.0.1');
"""
    def read(name, expected):
        result = invoke("app.request", name=name, path="/")
        assert result["status"] == 200 and base64.b64decode(result["data"]) == expected
    def forget(name, version):
        invoke("app.stop", name=name, version=version, confirm=name)
        invoke("app.delete", name=name, version=version, confirm=name)
        invoke("app.get",404,name=name)
    try:
        run("project","issue","local",other,"--save",other,"--ttl","600")
        project("computer","create",computer,"--runtime","runc","--wait")
        for filename, content in [("server.mjs",code), ("board.html","board")]:
            project("files","put", computer,filename,"-","--key",tag+"-"+filename.replace(".", "-"), stdin=content.encode())
        snap = project("snapshot","create",computer,"origin")["snapshot"]["id"]
        project("computer","sleep",computer,"--wait")
        origin = dict(version=0, key="create", computer=computer, snapshotId=snap, runtime="runc")
        album = dict(**origin,entry="server.mjs",name=a,environment={"APP_MARKER":secret})
        before = time.monotonic()
        with ThreadPoolExecutor(max_workers=2) as pool:
            task = pool.submit(invoke,"app.publish",**album)
            invoke("app.publish",name=b,entry="board.html",**origin)
            assert task.result()["version"]==1
        status("app",a,1,"active")
        status("app",b,1,"active")
        results = {"pairMs":round((time.monotonic()-before)*1000)}
        assert invoke("app.publish",**album)["replayed"]
        assert invoke("app.publish",409,**{**album,"environment":{"APP_MARKER":"changed"}})["error"]=="conflict"
        read(a,b"isolated")
        read(b,b"board")
        for op in ["get","logs","history","request"]:
            invoke("app."+op,(403,404,409,503),profile=other,name=a)
        invoke("app.delete",404,name=a,version=1,confirm=a,profile=other)
        assert invoke("app.delete",(400,409),name=a,version=1,confirm=a)["error"]=="stop_required"
        assert secret not in json.dumps(invoke("app.logs",name=a))
        assert secret not in json.dumps(invoke("app.history",name=a))
        assert invoke("app.deploy",400,name=a,version=1,entry="server.mjs",files={"server.mjs":code},
                      key="invalid",environment={"NODE_OPTIONS":"blocked"},runtime="runc")["error"]=="invalid_environment"
        project("computer","delete",computer,"--confirm",computer,"--wait")
        read(a,b"isolated")
        read(b,b"board")
        forget(a,1)
        assert invoke("app.publish",(400,409),**album)["error"]=="retired"
        invoke("app.request",(404,409,503),name=a)
        read(b,b"board")
        forget(b,1)
        results.update(separate=True,noConfigInLogs=True,noSiblingFiles=True,deniedCrossProject=True,
                       deletedOrigin=True,staleReplayRefused=True,otherStillReady=True)
        return results
    finally:
        for name in (a,b):
            result = invoke("app.get",(200,404),name=name)
            if "version" in result:
                forget(name,result["version"])
        state = invoke("computer.get",(200,404),computer=computer)
        if state.get("state") not in (None, "deleted"):
            project("computer","delete",computer,"--confirm",computer,"--wait")
        run("project","revoke","local",other)

if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
