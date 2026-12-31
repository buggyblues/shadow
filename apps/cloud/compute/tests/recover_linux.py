"""End-to-end in-guest service recovery. A local host is a single failure domain.
Only for disposable, explicitly opted-in fixtures. Each fault targets exactly
one idle, test-owned Docker ID. Do not infer regional availability from this.
"""
import base64
import json
import os
import secrets
import time

from development import Machine,elapsed,guard,inventory
from startup import docker,owned


APP="""import sqlite3
from http.server import BaseHTTPRequestHandler,HTTPServer
db=sqlite3.connect("orders.db")
db.execute("pragma synchronous=full")
db.execute("create table if not exists orders(id text primary key)")
class Server(BaseHTTPRequestHandler):
    def do_POST(self):
        key=self.path[1:]
        db.execute("insert or ignore into orders values (?)",(key,))
        db.commit()
        body=str(db.execute("select count(*) from orders").fetchone()[0]).encode()
        self.send_response(200)
        self.end_headers()
        self.wfile.write(body)
    def log_message(self,*args):
        pass
HTTPServer(("127.0.0.1",8177),Server).serve_forever()
"""
CLIENT="""import http.client,sys,time
for _ in range(30):
    try:
        request=http.client.HTTPConnection("127.0.0.1",8177,timeout=1)
        request.request("POST","/"+sys.argv[1],b"")
        reply=request.getresponse()
        assert reply.status==200 and int(reply.read())==int(sys.argv[2])
        break
    except OSError:
        time.sleep(.1)
else:
    raise RuntimeError("offline")
"""


def trial(index):
    guard()
    pc=Machine("startup-"+secrets.token_hex(4))
    expected=inventory()
    rows=[]
    try:
        pc.send("computer.create",runtime="runc",preset="development")
        current=pc.ready()
        volumes=inventory()-expected
        assert len(volumes)==1
        pc.attach()
        for name,source in (("api.py",APP),("client.py",CLIENT),("start.sh","exec python3 api.py\n")):
            pc.cmd('cd "$HOME" && echo '+base64.b64encode(source.encode()).decode()+' | base64 -d > '+name)
        pc.cmd('cd "$HOME" && ninoid-service install start.sh && python3 client.py row0 1')
        current=pc.release()
        for i in range(1,4):
            row=pc.wait(lambda r:r["online"] and (r.get("homeService") or {}).get("state")=="running")
            assert current["generation"]==row["generation"]
            identifier=owned(row,volumes)
            start=time.monotonic()
            assert docker("kill","--signal=KILL",identifier)==identifier
            current=pc.ready(row["generation"])
            ready=elapsed(start)
            assert current["recoveries"]==i and current["generation"]==row["generation"]+1
            pc.attach()
            connected=elapsed(start)
            # Replay the prior key, write a new key, then replay it. All three
            # commands operate on the same persistent SQLite-backed endpoint.
            pc.cmd(f'cd "$HOME" && python3 client.py row{i-1} {i} && python3 client.py row{i} {i+1} && python3 client.py row{i} {i+1}')
            business=elapsed(start)
            rows.append(dict(series=index,fault=i,readyMs=ready,terminalMs=connected,verifiedHttpMs=business))
            current=pc.release()
        if index==0:
            # Test the distinct five-minute computer replacement budget.
            row=pc.wait(lambda r:r["online"] and (r.get("homeService") or {}).get("state")=="running")
            final=owned(row,volumes)
            assert docker("kill","--signal=KILL",final)==final
            until_failed=time.monotonic()+18
            while time.monotonic()<until_failed and pc.get()["state"]!="failed":
                time.sleep(.15)
            failed=pc.get()
            assert failed["state"]=="failed" and failed["issue"]=="guest_lost" and failed["recoveries"]==3
            time.sleep(2.6)
            assert pc.get()["generation"]==row["generation"]
            pc.send("computer.stop")
            pc.wait(lambda x:x["state"]=="stopped")
            pc.send("computer.start")
            pc.ready()
            pc.attach()
            pc.cmd('cd "$HOME" && python3 client.py row3 4')
            pc.release()
        pc.delete()
        assert inventory()==expected
        return rows
    finally:
        pc.delete()


def exercise():
    assert os.environ.get("NINOID_TEST_GUEST_FAILURE")=="1"
    count=int(os.environ.get("NINOID_RECOVERY_SERIES","1"))
    assert 1<=count<=10
    rows=[row for i in range(count) for row in trial(i)]
    return dict(test="linux-recovery",runtime="runc",hostCount=1,samples=rows,
                sqliteHttpVerified=True,duplicateKeysNoExtraRows=True,
                ageBoundedRetries=True,explicitRepair=True,noVolumeLeak=True)


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
