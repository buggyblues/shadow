"""Opt-in integration with public, fixed HTTPS resources. No account,
project data or cookies are sent. Only for an idle, disposable Linux node.
"""
import base64
import json
import os
import secrets
import subprocess
import time

from development import Machine,elapsed,guard,inventory
from native import home
from startup import owned

PACKAGE="https://files.pythonhosted.org/packages/b7/ce/149a00dd41f10bc29e5921b496af8b574d8413afcd5e30dfa0ed46c2cc5e/six-1.17.0-py2.py3-none-any.whl"
SHA="4721f391ed90541fddacab5acf947aa0d3dc7d27b2e1e8eda2be8970586c3274"
PAGE="https://pypi.org/project/six/1.17.0/"
WHEEL=PACKAGE.split("/")[-1]
SCRIPT="""import hashlib,json,os,subprocess
from pathlib import Path
page=Path("page-"+os.environ["NINOID_RUN_ID"]+".html")
subprocess.run(["ninoid-fetch","get","release-page",str(page)],check=True)
data=page.read_bytes()
assert b"six 1.17.0" in data and b"<title>" in data
sha=hashlib.sha256(data).hexdigest()
with open("reports.ndjson","a") as stream:
    print(json.dumps(dict(slot=int(os.environ["NINOID_SLOT_UTC"]),size=len(data),hash=sha)),file=stream,flush=True)
    os.fsync(stream.fileno())
page.unlink()
"""
CHECK="""import json,subprocess
reports=[json.loads(line) for line in open("reports.ndjson")]
runs=json.loads(subprocess.check_output(["ninoid-schedule","history","website"]))
assert len(reports)>=2 and len({r["slot"] for r in reports})==len(reports)
assert sum(r["status"]=="succeeded" for r in runs)>=2
assert all(r["size"]>10000 and len(r["hash"])==64 for r in reports)
"""

def policy(resources=None,project="demo",tenant="local"):
    grants=[] if not resources else [dict(tenant=tenant,project=project,
               expires=int(time.time())+900,resources=resources)]
    return {"version":1,"grants":grants}


def sources(candidate=None,version=None,denied=False):
    args=["./cloud","--json","service","sources"]
    data=None
    if candidate is not None:
        args.append("-")
        data=json.dumps(candidate).encode()
    if version is not None:
        args+=["--apply-if",version]
    result=subprocess.run(args,input=data,capture_output=True,timeout=6)
    if denied:
        assert result.returncode!=0
        return
    assert result.returncode==0,(result.stderr or b"")[:112]
    return json.loads(result.stdout)


def exercise():
    guard()
    assert os.environ.get("NINOID_TEST_PUBLIC_SOURCES")=="1"
    initial=sources()
    assert initial["grants"]==[]
    version=initial["version"]
    pc=Machine("startup-"+secrets.token_hex(4))
    before=inventory()
    report={"test":"sources","runtime":"runc","package":"six","version":"1.17.0",
            "wheelSha256":SHA}
    def cmd(s):
        return pc.cmd('cd "$HOME" && '+s)
    def install(target):
        nonlocal version
        receipt=sources(target,version)
        assert receipt["previous"]==version and receipt["applied"]
        version=receipt["version"]
    def upload(name,s):
        cmd("echo "+base64.b64encode(s.encode()).decode()+" | base64 -d > "+name)
    def rejected(name,reason):
        cmd("! ninoid-fetch get "+name+" denied.bin 2>error && test ! -e denied.bin && grep -q "+reason+" error")
    wheel=dict(name="wheel",url=PACKAGE,sha256=SHA,bytes=16384)
    resources=[wheel,dict(wheel,name="bad",sha256="0"*64),dict(wheel,name="tiny",bytes=100),
               dict(name="release-page",url=PAGE,bytes=256000),
               dict(name="cancel-read",url=PAGE,bytes=256000)]
    try:
        pc.send("computer.create",preset="development",runtime="runc")
        current=pc.ready()
        disk=inventory()-before
        assert len(disk)==1
        owned(current,disk) # includes NetworkMode=none
        pc.attach()
        rejected("wheel","source_denied")
        sources(policy([dict(wheel,url="https://127.0.0.1/")]),denied=True)
        sources(policy([dict(wheel,url="https://pypi.org/?q=unexpected")]),denied=True)
        sources(policy(resources,tenant="foreign"),denied=True)
        invalid=policy(resources)
        invalid["grants"][0]["expires"]=1
        sources(invalid,denied=True)
        inspect=sources(policy(resources))
        assert not inspect["applied"] and sources()["version"]==version
        install(policy(resources,project="foreign"))
        rejected("wheel","source_denied")
        install(policy(resources))
        sources(policy(),"stale",denied=True)
        cmd("ninoid-fetch list | grep -q release-page")
        rejected("unlisted","source_denied")
        rejected("bad","digest_mismatch")
        rejected("tiny","size_limit_or_stream_error")
        report["downloadMs"]=cmd("ninoid-fetch get wheel "+WHEEL+" && echo '"+SHA+"  "+WHEEL+"' | sha256sum -c -")
        report["createVenvMs"]=cmd("python3 -m venv env && env/bin/python -I -c 'import importlib.util;assert importlib.util.find_spec(\"six\") is None'")
        report["installMs"]=cmd("env/bin/python -I -m pip --isolated --disable-pip-version-check install --no-deps --no-index --no-cache-dir --only-binary=:all: "+WHEEL)
        verify="""env/bin/python -I -c 'import six;assert six.__version__=="1.17.0" and six.ensure_text(b"linux")=="linux"'"""
        cmd(verify)
        # Revoke in the gap between a completed transfer and its delivery.
        log=home/"cloud.log"
        offset=log.stat().st_size
        cmd("(ninoid-fetch get cancel-read withdrawn.html >out 2>err || touch denied) & waitpid=$!")
        def completed():
            with log.open("rb") as f:
                f.seek(offset)
                return b"name=cancel-read result=ok" in f.read()
        deadline=time.monotonic()+16
        while not completed():
            assert time.monotonic()<deadline
            time.sleep(.002)
        install(policy())
        cmd("for i in $(seq 1 90);do test -f denied && break;sleep .1;done;test -f denied && test ! -f withdrawn.html && grep -q source_denied err")
        install(policy(resources))
        upload("page.py",SCRIPT)
        upload("report.sh","exec env/bin/python page.py\n")
        upload("check.py",CHECK)
        cmd("ninoid-schedule install website --every 8s report.sh --timeout 24s")
        pc.release()
        pc.send("computer.sleep")
        pc.wait(lambda r:r["state"]=="sleeping")
        start=time.monotonic()
        pc.send("computer.start")
        pc.ready()
        pc.attach()
        cmd(verify)
        report["reopenedImportMs"]=elapsed(start)
        pc.release()
        time.sleep(22)
        pc.attach()
        cmd("python3 check.py")
        report["twoWebsiteReportsVerifiedMs"]=elapsed(start)
        cmd("ninoid-schedule disable website")
        pc.release()
        install(policy())
        pc.delete()
        assert inventory()==before
        report.update(defaultDenied=True,tenantMismatchDenied=True,projectMismatchDenied=True,
                      invalidAddressRejected=True,expiredDenied=True,digestMismatchDenied=True,
                      oversizedRejected=True,staleChangeDenied=True,unknownAliasDenied=True,
                      inFlightRevocation=True,disabledNetwork=True,actualWheel=True,
                      freshVenv=True,persistentImport=True,twoScheduledPageReports=True,
                      finalGrantsEmpty=not sources()["grants"],noVolumeLeak=True)
        return report
    finally:
        if sources()["version"]==version and sources()["grants"]:
            install(policy())
        pc.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
