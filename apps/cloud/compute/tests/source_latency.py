"""Bounded, sequential named input measurements on an opted-in idle node."""
import json
import os
import re
import secrets
import time

from development import Machine,guard,inventory
from native import home
from sources import PACKAGE,WHEEL,SHA,policy,sources
from startup import owned


def exercise():
    guard()
    assert os.environ.get("NINOID_TEST_PUBLIC_SOURCES")=="1"
    method=os.environ["NINOID_SOURCE_MODE"]
    assert method in ("poll","channel")
    pc=Machine("startup-"+secrets.token_hex(4))
    before=inventory()
    existing=sources()
    assert not existing["grants"]
    grant=None
    def sample():
        time.sleep(2.6)
        metrics=pc.wait(lambda r:r["online"] and r["metrics"])["metrics"]
        return {k:metrics[k] for k in ("memoryBytes","cpuMilli","processes")}
    try:
        pc.send("computer.create",preset="development",runtime="runc")
        current=pc.ready()
        disks=inventory()-before
        cid=owned(current,disks)
        pc.attach()
        pc.cmd('cd "$HOME" && test -x /usr/local/bin/ninoid-fetch')
        unconfigured=sample()
        grant=sources(policy([dict(name="sample",url=PACKAGE,sha256=SHA,bytes=16384)]),existing["version"])["version"]
        granted=sample()
        log=home/"cloud.log"
        offset=log.stat().st_size
        times=[]
        for i in range(8):
            path=f"sample{i}.whl"
            times.append(pc.cmd('cd "$HOME" && ninoid-fetch get sample '+path+" && echo '"+SHA+"  "+path+"' | sha256sum -c -"))
        assert owned(pc.get(),disks)==cid
        with log.open("rb") as f:
            f.seek(offset)
            timings=re.findall(rb"name=sample result=ok bytes=11050 ms=([0-9]+)",f.read())
        assert len(timings)==len(times)
        sources(policy(),grant)
        grant=None
        removed=sample()
        pc.delete()
        assert inventory()==before
        return dict(test="source-latency",mode=method,bytes=11050,terminalMs=times,
                    httpsMs=[int(s) for s in timings],unconfigured=unconfigured,granted=granted,
                    revoked=removed,allVerified=True,noVolumeLeak=True)
    finally:
        if grant and sources()["version"]==grant:
            sources(policy(),grant)
        pc.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
