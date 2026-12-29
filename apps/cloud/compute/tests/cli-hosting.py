"""Exercise the public CLI via the local profile, including a real PTY and HTTP."""
import json
import os
from pathlib import Path
import pty
import secrets
import select
import signal
import subprocess
import tempfile
import time
import urllib.request
import urllib.error

home=Path(os.environ['NINOID_CLOUD_HOME'])
assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
assert (home/"address").read_text().startswith("127.0.0.1:")
client=[os.environ["NINOID_CLOUD_BIN"],"-p","demo"]
prefix="check-"+secrets.token_hex(4)
pc=prefix+"-pc"
app=prefix+"-app"
bot=prefix+"-bot"


def cli(*args, optional=False):
    p=subprocess.run([*client,"--json",*args],capture_output=True,timeout=65)
    if p.returncode and not optional:
        value=json.loads(p.stdout) if p.stdout else {}
        raise AssertionError((args[:2],p.returncode,value.get("error"),value.get("issue"),p.stderr.decode()[:160]))
    return json.loads(p.stdout) if p.stdout else {}


def pty_shell():
    master, slave=pty.openpty()
    p=subprocess.Popen([*client,"terminal",pc],stdout=slave,stdin=slave,stderr=slave)
    os.close(slave)
    def expect(needle):
        buf=b""
        limit=time.monotonic()+25
        while time.monotonic()<limit and p.poll() is None:
            if select.select([master],[],[],1)[0]:
                buf+=os.read(master,65536)
                if needle in buf:
                    return
        raise AssertionError(("terminal",p.poll(),len(buf),needle))
    try:
        expect(b"work")
        os.write(master,b"mkdir -p draft; echo cloud > draft/file.txt; echo $((410+72))\r")
        expect(b"482")
        os.write(master,b"\x1d")
        assert p.wait(timeout=6)==0
    finally:
        if p.poll() is None:
            p.terminate()
            p.wait(timeout=6)
        os.close(master)


def website():
    p=subprocess.Popen([*client,"app","serve",app,"--port","0"],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    try:
        assert select.select([p.stdout],[],[],12)[0]
        info=json.loads(p.stdout.readline())
        url=info["url"]
        assert url.startswith("http://127.0.0.1:") and info["visibility"]=="loopback"
        get=urllib.request.build_opener(urllib.request.ProxyHandler({})).open
        with get(url,timeout=15) as r:
            assert r.status==200 and r.headers["x-ninoid-version"]=='1'
            assert r.read()==b"<h1>Cloud</h1>"
        with get(url+'info.txt',timeout=15) as r:
            assert r.status==200 and r.read()==b"demo info"
        for h in ({"Origin":"https://else.invalid"},{"Host":"else.invalid"},{"Sec-Fetch-Site":"cross-site"}):
            try:
                get(urllib.request.Request(url,headers=h),timeout=8)
            except urllib.error.HTTPError as e:
                assert e.code==403
                e.close()
                continue
            raise AssertionError("disallowed cross-origin route")
    finally:
        if p.poll() is None:
            p.send_signal(signal.SIGINT)
            p.wait(timeout=8)


def exercise():
    report={"test":"cli-hosting"}
    with tempfile.TemporaryDirectory() as tmp:
        base=Path(tmp)
        html=base/'index.html'
        info=base/'info.txt'
        worker=base/'worker.py'
        html.write_text('<h1>Cloud</h1>')
        info.write_text('demo info')
        worker.write_text("""import json, sys
for line in sys.stdin:
    e=json.loads(line)
    if e['type']=='hello':
        print(json.dumps(dict(type='ready',protocol=1)),flush=True)
    else:
        print(json.dumps(dict(id=e['id'],reply='ok '+e['text'],state={})),flush=True)
""")
        deploy=["--key","first","--version","0","--runtime","runc","--wait"]
        try:
            svc=cli("app","deploy",app,str(html),"--file","info.txt="+str(info),*deploy)
            assert svc["state"]=="active"
            assert cli("bot","deploy",bot,str(worker),*deploy)["state"]=="active"
            assert cli("computer","create",pc,"--runtime","runc","--mem","384","--wait")["online"]
            assert cli("computer","hold",pc)["owner_mode"]
            pty_shell()
            assert cli("computer","save",pc,"--wait")["workspace_state"]=="live"
            current=cli("computer","release",pc,"--wait")
            assert current["workspace_state"]=="idle" and current["owner_mode"] is False
            report.update(pty=True,saved=True,returnedControl=True)
            website()
            report.update(privateOrigin=True,scopedFiles=True)
            out=cli("bot","send",bot,"cloud","--session","demo","--key","q1","--wait")
            assert out["reply"]=="ok cloud"
            assert cli("bot","receipt",bot,"q1")["id"]==out["id"]
            report["botReceipt"]=True
            return report
        finally:
            who=cli("computer","get",pc,optional=True)
            if who.get("owner_mode"):
                cli("computer","discard",pc,"--confirm",pc)
            if who.get("name")==pc:
                cli("computer","delete",pc,"--confirm",pc,"--wait")
            for kind,name in [("app",app),("bot",bot)]:
                detail=cli(kind,"get",name,optional=True)
                if detail.get("name")==name:
                    cli(kind,"stop",name,"--version",str(detail["version"]),"--confirm",name)


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
