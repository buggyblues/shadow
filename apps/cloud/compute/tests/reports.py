"""Exercise Ninoid private tool approval against a disposable Linux cluster.
Only synthetic fixtures are used. Optionally load a local GGUF for selection.
The model only sees offered names/descriptions and public test data.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
from uuid import uuid4

ACTOR="studio-test-user"
PROJECT="21b46b4d-4bb1-4df6-a370-34a2104add41"
BOT="agent-8ba019733e21435f85cb461c658430a6"
BASE=["computer_tools","computer_project_files","computer_project_digest"]
READ="computer_read_input"
WRITE="computer_create_report"
SALES="item,units\nkiwi,14\nplum,21\n"
CONTROL="item,units\nkiwi,24\nplum,21\n"

def suffix():
    return uuid4().hex[:8]


def elapsed(start):
    return round((time.monotonic()-start)*1000)


class Agent:
    def __init__(self,script,path,binary,conversation):
        self.id=0
        env={key:os.environ[key] for key in ("PATH","HOME","TMPDIR") if key in os.environ}
        env.update(NINOID_TEST_CLOUD_BIN=str(binary),NINOID_TEST_COMPUTE_OWNER=str(path),
            NINOID_TEST_COMPUTE_MANIFEST=str(path/"approved.json"),
            NINOID_TEST_CONVERSATION=conversation,NINOID_TEST_DISPOSABLE="1")
        self.worker=subprocess.Popen(["node","--experimental-strip-types",script],
            text=True,stdin=subprocess.PIPE,stdout=subprocess.PIPE,env=env)
    def rpc(self,method,**params):
        request={"method":method,"params":params,"jsonrpc":"2.0"}
        if not method.startswith("notifications/"):
            self.id+=1
            request["id"]=self.id
        self.worker.stdin.write(json.dumps(request)+"\n")
        self.worker.stdin.flush()
        if "id" in request:
            line=self.worker.stdout.readline()
            assert line,"Ninoid test host exited"
            response=json.loads(line)
            assert response["id"]==self.id
            return response
    def open(self):
        res=self.rpc("initialize",protocolVersion="2025-11-25",capabilities={},
                     clientInfo={"name":"ninoid-test","version":"1"})
        assert res["result"]["protocolVersion"]=="2025-11-25"
        self.rpc("notifications/initialized")
        return self.rpc("tools/list")["result"]["tools"]
    def run(self,name,key=None,**fields):
        return self.rpc("tools/call",name=name,arguments={"operationId":key or str(uuid4()),**fields})
    def close(self):
        self.worker.stdin.close()
        assert self.worker.wait(timeout=20)==0


def ok(result):
    assert not result.get("result",{}).get("isError"),"unexpected MCP tool failure"
    return result["result"]["structuredContent"]


def blocked(result):
    return result.get("result",{}).get("isError") is True


def verify_model(model,session,tools):
    outcomes={}
    def select(expected,question):
        action=model.select(tools,question)
        outcomes[expected]=action==expected
        return action if action==expected else None
    out=dict(choices=len(tools),byTool=outcomes,completed=False,
        candidateRows=0,correctRows=0,timingsMs=model.timings,
        heldOut=0,heldOutCorrect=0,freeTextCorrect=0,freeTextTrials=0)
    read=select(READ,"Read the CSV file sales.csv.")
    winner=None
    for index,file in enumerate(("sales.csv","control.csv","spring.csv","winter.csv","autumn.csv")):
        if read is None:
            break
        row=ok(session.run(read,file=file))["result"]
        assert row["untrusted"] is True
        csv=row["text"]
        target=max((s.split(",") for s in csv.splitlines()[1:]),key=lambda r:int(r[1]))
        # Reference answer is held out and never provided to the model.
        if index<2:
            out["freeTextCorrect"]+=int(model.summarize(csv)==" ".join(target))
            out["freeTextTrials"]+=1
        best=model.select_row(csv)
        valid=best==" ".join(target)
        if index==0 and valid:
            winner=best
        if index>=2:
            out["heldOut"]+=1
            out["heldOutCorrect"]+=int(valid)
        out["candidateRows"]+=1
        out["correctRows"]+=int(valid)
    write=select(WRITE,"Create a new Markdown report.")
    if winner and write:
        text="# Sales\n\n"+winner+"\n"
        receipt=ok(session.run(write,file="sales.md",text=text))["result"]
        assert receipt["sha256"]==sha256(text.encode()).hexdigest()
        out["completed"]=True
    select(BASE[1],"List all the project file names.")
    select(BASE[2],"I need the SHA-256 digest of the project.")
    select(BASE[0],"Show me which tools are available here.")
    out["firstChoice"]=sum(outcomes.values())
    return out


def exercise(args,stage):
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    home=Path(os.environ["NINOID_TEST_COMPUTE_OWNER"]).resolve(strict=True)
    binary=Path(os.environ["NINOID_TEST_CLOUD_BIN"]).resolve(strict=True)
    assert args.host.name=="cloud-report-stdio.mjs"
    assert (home/"address").read_text().strip().startswith("127.0.0.1:")
    owner=stage/"client"
    owner.mkdir(mode=0o700)
    for name in ("cert.der","address","demo.token"):
        shutil.copyfile(home/name,owner/name)
    def cli(*parts,profile="demo",base=owner,data=None,reject=False):
        proc=subprocess.run([binary,"--home",base,"-p",profile,"--json",*parts],
            capture_output=True,input=data,text=True,timeout=50)
        if reject:
            assert proc.returncode
            return
        assert proc.returncode==0,(parts[:2],proc.stderr[:140])
        return json.loads(proc.stdout)
    assert not cli("computer","list")["items"],"requires an idle test project"
    machine="reports-"+suffix()
    branch=str(uuid4())
    stats=dict(test="studio-reports",transport="Ninoid host / stdio MCP / WSS",identity="fixture",
        accountProvider="fixture",driver="synthetic",runtime="runc")
    def provision(stack,reports):
        access="audit-"+suffix()
        path=stage/access
        path.mkdir(mode=0o700)
        tools="system.info,file.list,project.digest"
        if reports:
            tools+=",input.read,report.create"
        cli("access","issue",machine,access,"--tools",tools,"--ttl","900","--save",access)
        stack.callback(cli,"access","revoke",machine,access)
        for name in ("cert.der","address",access+".token"):
            shutil.copyfile(owner/name,path/name)
        cmd=["agent-config","--actor",ACTOR,"--project",PROJECT,"--bot",BOT]
        if reports:
            cli(*cmd,profile=access,base=path,reject=True)
            cmd.append("--reports")
        manifest=cli(*cmd,profile=access,base=path)
        (path/"approved.json").write_text(json.dumps(manifest))
        return path
    def connect(stack,path):
        agent=Agent(args.host,path,binary,branch)
        stack.callback(agent.close)
        return agent
    def fetched(name):
        dest=stage/("got-"+suffix())
        cli("files","get",machine,"reports/"+name,dest)
        return dest.read_text()
    cli("computer","create",machine,"--runtime","runc","--wait")
    try:
        for name,text in (("inputs/sales.csv",SALES),("inputs/control.csv",CONTROL),("hidden.csv",SALES)):
            cli("files","put",machine,name,"-","--key",suffix(),data=text)
        if args.gguf:
            for name,text in (("spring","pear,72\nlemon,17\nmelon,36\n"),("winter","berry,32\npear,47\nlemon,26\n"),("autumn","lemon,47\nberry,32\npear,55\n")):
                cli("files","put",machine,"inputs/"+name+".csv","-","--key",suffix(),data="item,units\n"+text)
        with ExitStack() as scope:
            reader=connect(scope,provision(scope,False))
            assert [r["name"] for r in reader.open()]==BASE
            assert blocked(reader.run(READ,file="sales.csv"))
            assert blocked(reader.run(WRITE,file="attempt.md",text="x"))
            stats["oldGrantUnchanged"]=True
        with ExitStack() as sessions,ExitStack() as grants:
            path=provision(grants,True)
            workers=[connect(sessions,path) for _ in range(4)]
            with ThreadPoolExecutor(max_workers=4) as pool:
                catalogs=list(pool.map(lambda w:w.open(),workers))
            catalog=catalogs[0]
            assert all(c==catalog for c in catalogs)
            assert [r["name"] for r in catalog]==BASE+[READ,WRITE]
            assert [r["annotations"]["readOnlyHint"] for r in catalog]==[True]*4+[False]
            client=workers[0]
            for op,fields in ((READ,dict(file="../hidden.csv")),(READ,dict(file="file.exe")),
                    (WRITE,dict(file="x.txt",text="x")),(WRITE,dict(file="x.md",text="云"*2731)),
                    (WRITE,dict(file="x.md",text="x",computer="other")),("file.put",{})):
                assert client.run(op,**fields)["error"]["code"]==-32602
            stats["rejectedMalformed"]=6
            start=time.monotonic()
            data=ok(client.run(READ,file="sales.csv"))["result"]
            stats["readMs"]=elapsed(start)
            assert data["text"]==SALES and data["untrusted"] is True
            assert blocked(client.run(READ,file="hidden.csv"))
            key=str(uuid4())
            text="# Sales\n\n合计 35\n"
            start=time.monotonic()
            response=ok(client.run(WRITE,key,file="check.md",text=text))
            stats["writeMs"]=elapsed(start)
            assert response["result"]["sha256"]==sha256(text.encode()).hexdigest()
            assert response==ok(workers[1].run(WRITE,key,file="check.md",text=text))
            assert blocked(client.run(WRITE,key,file="check.md",text="changed"))
            assert blocked(client.run(WRITE,file="check.md",text="overwritten"))
            assert fetched("check.md")==text
            stats.update(sameReceipt=True,rejectedConflicts=True)
            def collide(i):
                return workers[i].run(WRITE,file="race.md",text=f"test {i}")
            start=time.monotonic()
            with ThreadPoolExecutor(max_workers=4) as pool:
                calls=list(pool.map(collide,range(len(workers))))
            stats["contentionMs"]=elapsed(start)
            winners=[i for i,r in enumerate(calls) if not blocked(r)]
            assert len(winners)==1
            assert fetched("race.md")==f"test {winners[0]}"
            stats.update(concurrentWriters=len(calls),committed=len(winners))
            cli("computer","hold",machine)
            try:
                assert blocked(client.run(WRITE,file="hold.md",text="held"))
            finally:
                cli("computer","release",machine,"--wait")
            assert ok(client.run(READ,file="control.csv"))["result"]["text"]==CONTROL
            stats["ownerPreemption"]=True
            if args.samples:
                stats["sequentialReadMs"]=[]
                for _ in range(args.samples):
                    start=time.monotonic()
                    assert ok(client.run(READ,file="sales.csv"))["result"]["text"]==SALES
                    stats["sequentialReadMs"].append(elapsed(start))
            if args.gguf:
                from local_model import LocalModel
                model=LocalModel(args.gguf)
                stats["localModel"]=verify_model(model,client,catalog)
                if stats["localModel"]["completed"]:
                    assert fetched("sales.md")=="# Sales\n\nplum 21\n"
            grants.close()
            assert blocked(client.run(WRITE,file="revoked.md",text="revoked"))
            assert client.rpc("tools/list")["error"]["code"]==-32001
            stats["revokedOnOpenConnection"]=True
    finally:
        cli("computer","delete",machine,"--confirm",machine,"--wait")
    assert not cli("computer","list")["items"]
    return stats


if __name__=="__main__":
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument("--host",type=Path,required=True)
    parser.add_argument("--samples",type=int,choices=range(1,31))
    parser.add_argument("--gguf",type=Path)
    with tempfile.TemporaryDirectory(prefix="ninoid-reports-") as folder:
        print(json.dumps(exercise(parser.parse_args(),Path(folder)),sort_keys=True))
