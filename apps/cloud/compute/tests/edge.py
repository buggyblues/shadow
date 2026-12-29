"""Single-host real TLS, disposable service grants and authenticated Bot events.
No public listener, external account, outbound requests, or production credentials.
"""
import base64
import concurrent.futures as futures
import hashlib
import hmac
import http.client
import json
import math
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import statistics
import subprocess
import tempfile
import threading
import time

from native import home, http as rpc, root, run, until
from hosting import BOT

APP = """from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
import json, os, time, threading
entered=threading.Event()
release=threading.Event()
class Handler(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.send_response(200)
        self.send_header('Content-Type','text/plain')
        self.end_headers()
    def do_GET(self):
        if self.path=='/hold-reauth':
            entered.set()
            release.wait(timeout=4)
        elif self.path=='/finish-hold':
            release.set()
        elif self.path.startswith('/hold'):
            print('holding '+self.path,flush=True)
            time.sleep(0.6)
        if self.path=='/probe-hold':
            data=b'entered' if entered.is_set() else b'pending'
            mime='text/plain'
        elif self.path=='/':
            data=b'<!doctype html><html lang="en"><title>Service</title><h1>Linux test v1</h1><output></output><script>fetch("/version").then(r=>r.text()).then(t=>document.querySelector("output").textContent=t)</script></html>'
            mime='text/html'
        elif self.path.startswith('/headers'):
            data=json.dumps(dict(self.headers.items())).encode()
            mime='application/json'
        elif self.path=='/echo' and self.command=='POST':
            data=self.rfile.read(int(self.headers.get('content-length','0')))
            mime=self.headers['content-type']
        else:
            data=('v1 '+self.path).encode()
            mime='text/plain'
        self.send_response(200)
        self.send_header('Access-Control-Allow-Origin','*')
        self.send_header('Set-Cookie','example=1')
        self.send_header('Location','https://redirect.example.test/')
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    do_POST=do_GET
class Server(ThreadingHTTPServer):
    request_queue_size=96
Server(('127.0.0.1',int(os.environ['PORT'])),Handler).serve_forever()
"""
APP_DOMAIN="app.localhost"
READ_DOMAIN="read.localhost"
BOT_DOMAIN="bot.localhost"
ALT_DOMAIN="alt.localhost"
STATIC_DOMAIN="static.localhost"
SHORT_DOMAIN="short.localhost"
DOMAINS=(APP_DOMAIN,READ_DOMAIN,BOT_DOMAIN,ALT_DOMAIN,STATIC_DOMAIN,SHORT_DOMAIN)

class Connection(http.client.HTTPSConnection):
    def connect(self):
        raw=socket.create_connection(("127.0.0.1",self.port),timeout=12)
        self.sock=self._context.wrap_socket(raw,server_hostname=self.host)

def signed(content,key,domain=BOT_DOMAIN,clock=None):
    ts=str(clock if clock is not None else int(time.time()))
    signing=f"ninoid.v1\n{domain}\n{ts}\n".encode()+content
    tag=hmac.new(key.encode(),signing,"sha256").hexdigest()
    return {"content-type":"application/json","x-ninoid-timestamp":ts,"x-ninoid-signature":"v1="+tag}

def cert(path):
    subprocess.run(["openssl","req","-newkey","rsa:2048","-x509","-nodes","-days","1","-subj","/CN="+APP_DOMAIN,
        "-addext","subjectAltName="+",".join("DNS:"+d for d in DOMAINS),
        "-keyout",str(path/"key.pem"),"-out",str(path/"cert.pem")],check=True,capture_output=True,timeout=12)
    (path/"key.pem").chmod(0o600)
    for name in ("cert.der","address"):
        shutil.copyfile(home/name,path/name)

class Listener:
    def __init__(self,path,domains=DOMAINS):
        self.path=path
        self.ctx=ssl.create_default_context(cafile=path/"cert.pem")
        self.domains=domains
    def command(self):
        args=[root/"cloud","--home",self.path,"endpoint","serve","--cert",self.path/"cert.pem",
              "--key",self.path/"key.pem","--listen","127.0.0.1:0"]
        for domain in self.domains:
            args.extend(["--route",self.path/domain])
        return args
    def __enter__(self):
        # Only this subdirectory has the externally presented TLS key.
        assert not list(self.path.glob("*.token"))
        self.proc=subprocess.Popen(self.command(),stdout=subprocess.PIPE,stderr=subprocess.PIPE,
            env={k:v for k,v in os.environ.items() if k in ("HOME","PATH","NINOID_CLOUD_BIN")})
        line=self.proc.stdout.readline()
        if not line:
            raise RuntimeError("listener failed: "+self.proc.stderr.read().decode()[:160])
        self.address=json.loads(line)["listen"]
        assert self.address.startswith("127.0.0.1:")
        self.port=int(self.address.rsplit(":",1)[1])
        return self
    def __exit__(self,*args):
        self.proc.terminate()
        self.proc.communicate(timeout=6)
    def client(self,domain=APP_DOMAIN):
        return Connection(domain,self.port,timeout=12,context=self.ctx)
    def call(self,domain=APP_DOMAIN,path="/version",body=None,headers=None,method=None,connection=None):
        c=connection or self.client(domain)
        try:
            c.request(method or ("GET" if body is None else "POST"),path,body=body,headers=headers or {})
            r=c.getresponse()
            return r.status, r.headers, r.read()
        finally:
            if not connection:c.close()
    def stats(self):
        pid=Path(f"/proc/{self.proc.pid}")
        cpu=sum(int(v) for v in (pid/'stat').read_text().split()[13:15])
        pss=int(next(v for v in (pid/'smaps_rollup').read_text().splitlines() if v.startswith("Pss:")).split()[1])
        return cpu,pss
    def event(self,domain,secret,data,wait=True):
        body=json.dumps(data,ensure_ascii=False,separators=(",",":")).encode("utf-8")
        def send():
            code,_,result=self.call(domain,"/events",body,signed(body,secret,domain))
            if wait and code==202:return
            return code,json.loads(result) if result[:1]==b"{" else None
        return until(send,timeout=12)

def measure(server,clients,rounds=3,domain=APP_DOMAIN):
    ready=threading.Barrier(clients+1,timeout=25)
    done=threading.Barrier(clients+1,timeout=25)
    def worker(i):
        c=server.client(domain)
        rows=[]
        try:
            c.connect()
            for turn in range(rounds):
                url=f"/value?client={i}&wave={turn}"
                ready.wait()
                t=time.perf_counter_ns()
                status,_,result=server.call(domain,url,connection=c)
                elapsed=round((time.perf_counter_ns()-t)/1000)
                if status==200:
                    assert result==("v1 "+url).encode()
                else:assert status in (429,503),status
                rows.append([status,elapsed])
                done.wait()
        finally:c.close()
        return rows
    with futures.ThreadPoolExecutor(max_workers=clients) as pool:
        pending=[pool.submit(worker,i) for i in range(clients)]
        elapsed=[]
        pss=[]
        cpu=[]
        for _ in range(rounds):
            # Exclude the TLS handshake on the first wave from application latency.
            until(lambda:ready.n_waiting==clients,timeout=24)
            start,before=server.stats()
            then=time.perf_counter_ns()
            ready.wait()
            done.wait()
            elapsed.append(round((time.perf_counter_ns()-then)/1000))
            end,after=server.stats()
            pss.extend([before,after])
            cpu.append(round(1000*(end-start)/os.sysconf("SC_CLK_TCK")))
        rows=[r for p in pending for r in p.result()]
    ok=sorted(v for code,v in rows if code==200)
    assert len(ok)>0
    return dict(clients=clients,rounds=rounds,ok=len(ok),limited=sum(code==429 for code,_ in rows),
                unavailable=sum(code==503 for code,_ in rows),p50us=statistics.median(ok),
                p95us=ok[math.ceil(.95*len(ok))-1],p99us=ok[math.ceil(.99*len(ok))-1],
                elapsedUs=elapsed,okPerSecond=round(len(ok)*1e6/sum(elapsed),2),maxSampledPssKiB=max(pss),
                edgeCpuMs=sum(cpu),samples=rows)


def exercise(path,inspect=None,slow=False):
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    status=run("cluster","status")
    assert not any(status[k] for k in ("computers","placed","running","pending","queued"))
    tag=secrets.token_hex(4)
    scope="edge-"+tag
    app,bot,site="app-"+tag,"bot-"+tag,"site-"+tag
    handles=[("app",app),("bot",bot),("app",site)]
    def call(op,expected=200,**kw):
        return rpc(scope,dict(op=op,**kw),expected)
    def deploy(kind,name,version,src,entry="main.py",state="active"):
        job=call(kind+".deploy",name=name,entry=entry,key=f"r-{name}-{version}",version=version,
            files={entry:src},runtime="runc",cpu=250,mem=128)
        assert job["version"]==version+1
        def ready():
            desc=call(kind+".get",name=name)
            if desc["latest"]["state"]=="failed" and state!="failed":raise AssertionError(desc["latest"]["issue"])
            return desc["latest"]["state"]==state and (state!="active" or desc["ready"])
        until(ready,timeout=52)
    def grant(domain,kind,name,write=False,ttl=3600):
        file=path/domain
        receipt=run("endpoint","issue",kind,name,"--host",domain,"--ttl",str(ttl),
            "--out",str(file),*(["--allow-write"] if write else []),profile=scope)
        assert receipt["ok"] and file.stat().st_mode & 0o077==0
        assert "token" not in receipt and "signingKey" not in receipt
        return dict(json.loads(file.read_text()),id=receipt["id"])
    def revoke(entry):
        assert call("endpoint.revoke",id=entry["id"])["ok"]
    def direct(entry,op,expected=403,**kw):
        extra={"Authorization":"Bearer "+entry["token"]}
        return rpc(None,dict(op=op,**kw),expected,extra)
    def stop(kind,name):
        info=call(kind+".get",(200,404),name=name)
        if "version" in info:
            call(kind+".stop",name=name,version=info["version"],confirm=name)
    def alive():
        return call("endpoint.list")["items"]
    def valid_path(server):
        code,h,b=server.call()
        assert code==200 and b==b"v1 /version",(code,b[:40])
        assert h["cache-control"]=="no-store" and h["x-content-type-options"]=="nosniff"
        assert h["access-control-allow-origin"] is None and h["set-cookie"] is None and h["location"] is None
    def post_event(server,key,session="demo",text="hello",entry=None):
        entry=entry or main
        return server.event(entry["host"],entry["signingKey"],dict(key=key,session=session,text=text))
    run("project","issue","local",scope,"--save",scope)
    ended=False
    report=dict(loopbackOnly=True,fixtureIdentities=True,realTls=True,runtime="runc")
    try:
        cert(path)
        deploy("app",app,0,APP)
        deploy("bot",bot,0,BOT)
        deploy("app",site,0,"<h1>published</h1>","index.html")
        write=grant(APP_DOMAIN,"app",app,True)
        read=grant(READ_DOMAIN,"app",app)
        main=grant(BOT_DOMAIN,"bot",bot)
        alt=grant(ALT_DOMAIN,"bot",bot)
        static=grant(STATIC_DOMAIN,"app",site)
        initial=time.monotonic()
        short=grant(SHORT_DOMAIN,"app",app,ttl=60)
        issued=alive()
        assert len(issued)==6 and all("digest" not in row and "token" not in row for row in issued)
        assert rpc("demo",dict(op="endpoint.revoke",id=main["id"]),404)["error"]=="not_found"
        assert rpc("admin",dict(op="endpoint.list"),403)["error"]=="denied"
        for op in ["whoami","computer.list","app.list","bot.list","endpoint.list"]:
            assert direct(write,op)["error"]=="denied"
        direct(write,"app.request",name=app)
        direct(main,"bot.send",name=bot,key="normal",session="demo",text="hello")
        direct(main,"endpoint.fetch",name=app,host=APP_DOMAIN)
        direct(read,"endpoint.fetch",name=app,host=READ_DOMAIN,method="POST")
        direct(write,"endpoint.fetch",name=site,host=APP_DOMAIN)
        direct(write,"endpoint.fetch",name=app,host=READ_DOMAIN)
        direct(write,"endpoint.event",name=bot,host=BOT_DOMAIN,key="wrong",session="demo",text="hi")
        direct(main,"endpoint.event",name=bot,host=ALT_DOMAIN,key="wrong",session="demo",text="hi")
        call("endpoint.fetch",403,name=app,host=APP_DOMAIN)
        call("endpoint.event",403,name=bot,host=BOT_DOMAIN,key="wrong",session="demo",text="hi")
        report.update(scopeBound=True,projectOnly=True,noSecretInList=True,noProjectProfile=True)
        with Listener(path) as server:
            valid_path(server)
            assert server.call(STATIC_DOMAIN,"/")[2]==b"<h1>published</h1>"
            assert server.call(SHORT_DOMAIN)[0]==200
            assert server.call(READ_DOMAIN,"/echo",b"never")[0]==405
            assert server.call(APP_DOMAIN,"/echo",b"hello",{"Content-Type":"text/plain; charset=UTF-8"})[2]==b"hello"
            assert server.call(APP_DOMAIN,"/echo",b"hi",{"Origin":"https://other.localhost"})[0]==403
            full=b"a"*98304
            assert server.call(APP_DOMAIN,"/echo",full)[2]==full
            for extra in [1,8192,1,16384]:
                assert server.call(APP_DOMAIN,"/echo",full+b"a"*extra)[0]==413
            assert server.call(APP_DOMAIN,"/headers",headers={"Host":BOT_DOMAIN})[0]==421
            assert server.call(APP_DOMAIN,"https://other.example.test/")[0] in (400,421)
            code,h,raw=server.call(APP_DOMAIN,"/headers",headers={"Cookie":"fake=discard","Authorization":"fixture",
                 "X-Forwarded-For":"example", "X-User":"discard"})
            assert code==200
            seen={k.lower():v for k,v in json.loads(raw).items()}
            assert set(seen).isdisjoint({"cookie","authorization","x-forwarded-for","x-user"}) and seen["host"]=="localhost"
            assert server.call(APP_DOMAIN,"/headers",method="HEAD")[0]==200
            report.update(staticSite=True,dynamicSite=True,requestAndResponseIsolation=True,readOnlyEnforced=True,
                          badAuthorityDenied=True,bodyLimit=True)
            event=dict(key="same",session="demo",text="hello")
            body=json.dumps(event).encode()
            secret=main["signingKey"]
            stamp=int(time.time())
            for bad in [{"Content-Type":"application/json"},signed(body,secret,clock=stamp-120),
                        signed(body,secret,clock=stamp+120),signed(body,secret,ALT_DOMAIN),signed(body+b" ",secret),
                        signed(body,alt["signingKey"])]:
                assert server.call(BOT_DOMAIN,"/events",body,bad)[0]==401
            assert server.call(BOT_DOMAIN,"/events?forward=1",body,signed(body,secret))[0]==404
            with futures.ThreadPoolExecutor(max_workers=16) as pool:
                one=list(pool.map(lambda _:post_event(server,"same"),range(16)))
            assert all(code==200 and data==dict(key="same",state="succeeded",reply="1 hello") for code,data in one),one[:2]
            assert post_event(server,"same",text="changed")[0]==409
            assert post_event(server,"same",entry=alt)[1]["reply"]=="1 hello"
            call("bot.send",name=bot,**event)
            assert until(lambda:(x:=call("bot.receipt",name=bot,key="same"))["state"]=="succeeded" and x["reply"])=="1 hello"
            event["key"]="lost"
            body=json.dumps(event).encode()
            client=server.client(BOT_DOMAIN)
            client.request("POST","/events",body=body,headers=signed(body,secret))
            ack=client.getresponse()
            assert ack.status in (200,202)
            ack.close()
            client.close()
            report.update(badSignatures=6,concurrentEvents=len(one),singleDelivery=True,changedBodyDenied=True,privateSessionIsolated=True)
            report["idleBeforeLoadKiB"]=server.stats()[1]
            report["bursts"]=[measure(server,n) for n in (1,8,32,64)]
            # An intentionally slow domain cannot occupy another domain's
            # application slots or delay a signed turn on a different Bot.
            with futures.ThreadPoolExecutor(max_workers=24) as pending:
                start=threading.Barrier(25,timeout=8)
                def pressure(i):
                    c=server.client()
                    c.connect()
                    start.wait()
                    s=time.monotonic()
                    try:
                        code,_,body=server.call(APP_DOMAIN,f"/hold-fill-{i}",connection=c)
                        if code==200:assert body==f"v1 /hold-fill-{i}".encode()
                        else:assert code==429,code
                        return [code,round(1000*(time.monotonic()-s))]
                    finally:c.close()
                work=[pending.submit(pressure,i) for i in range(24)]
                start.wait()
                until(lambda:"holding /hold-fill-" in call("app.logs",name=app)["logs"],timeout=4)
                before=time.monotonic()
                assert server.call(STATIC_DOMAIN,"/")[2]==b"<h1>published</h1>"
                site_time=round(1000*(time.monotonic()-before))
                before=time.monotonic()
                assert post_event(server,"fairness",session="other")[1]["reply"]=="1 hello"
                bot_time=round(1000*(time.monotonic()-before))
                held=[p.result() for p in work]
                rejected=[ms for code,ms in held if code==429]
                assert len(rejected)>=8 and any(code==200 for code,_ in held)
                report["slow"]=dict(rows=held,rejected=len(rejected),siteMs=site_time,botMs=bot_time)
                report["otherHostsServed"]=True
            if inspect:inspect(server)
            # An established client must not survive grant revocation.
            c=server.client(READ_DOMAIN)
            assert server.call(READ_DOMAIN,connection=c)[0]==200
            with futures.ThreadPoolExecutor(max_workers=1) as pool:
                ongoing=pool.submit(server.call,READ_DOMAIN,"/hold-reauth")
                until(lambda:server.call(APP_DOMAIN,"/probe-hold")[2]==b"entered",timeout=3)
                assert not ongoing.done()
                revoke(read)
                assert not ongoing.done()
                assert server.call(APP_DOMAIN,"/finish-hold")[0]==200
                delayed=ongoing.result()
                assert delayed[0]==404,delayed[0]
            assert server.call(READ_DOMAIN,connection=c)[0]==404
            c.close()
            valid_path(server)
            report.update(recheckedInFlight=True,keepAliveRevoked=True)
        with Listener(path) as server:
            assert post_event(server,"lost")[1]["reply"]=="2 hello"
            assert post_event(server,"next")[1]["reply"]=="3 hello"
            revoke(main)
            assert post_event(server,"next")[0]==404
            (path/BOT_DOMAIN).unlink()
            main=grant(BOT_DOMAIN,"bot",bot)
            report.update(listenerRestart=True,lostResponseReplayed=True)
        with Listener(path) as server:
            assert post_event(server,"next")[1]["reply"]=="3 hello"
            assert post_event(server,"rotated")[1]["reply"]=="4 hello"
            report["rotatedWithoutDuplicate"]=True
            deploy("app",app,1,"raise SystemExit(7)\n",state="failed")
            valid_path(server)
            deploy("app",app,2,APP.replace("v1 ","v3 "))
            assert server.call()[2]==b"v3 /version"
            call("app.rollback",name=app,version=3,target=1,key="restore")
            until(lambda:call("app.get",name=app)["latest"]["state"]=="active")
            valid_path(server)
            report.update(failedRolloutPreserved=True,newVersion=True,rollback=True)
            if slow:
                until(lambda:server.call(SHORT_DOMAIN)[0]==404,timeout=68)
                report["expiryMs"]=round(1000*(time.monotonic()-initial))
                assert report["expiryMs"]>=59950 and all(x["id"]!=short["id"] for x in alive())
            stop("app",site)
            assert all(x["id"]!=static["id"] for x in alive())
            assert server.call(STATIC_DOMAIN,"/")[0]==404
            report["stopRevoked"]=True
            stop("bot",bot)
            run("project","revoke","local",scope)
            ended=True
            assert server.call()[0]==404
            assert post_event(server,"next")[0]==404
            report["projectRevoked"]=True
            return report
    finally:
        if not ended:
            try:
                for k,n in handles:
                    stop(k,n)
            finally:run("project","revoke","local",scope)
        (home/(scope+".token")).unlink(missing_ok=True)
        until(lambda:run("cluster","status")["placed"]==0,timeout=35)

if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="endpoint-test-",dir=home.parent) as d:
        print(json.dumps(exercise(Path(d),slow="NINOID_TEST_EXPIRY" in os.environ),sort_keys=True))
