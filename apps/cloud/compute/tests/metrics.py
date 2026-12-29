"""Sample real terminal CPU/memory through the project API over TLS."""
import json
import os
import secrets
import time
from sessions import connect, rpc, until, wait_text


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    name="counters-"+secrets.token_hex(4)
    def pc(op, expected=200, **params):
        return rpc(op,expected,computer=name,**params)
    def get():
        return pc("computer.get")
    def latest():
        item=get()
        assert item["name"]==name
        if item["online"] and item["metrics"]:
            assert item["started"] and item["recent"]
            assert not {"node","cid","drive_hash","files","verified"} & set(item)
            return item["metrics"]
    ws=None
    try:
        pc("computer.create",preset="terminal",runtime="runc",cpu=500,mem=256)
        first=until(latest)
        assert 0<first["memoryBytes"]<256*1048576
        pc("computer.hold")
        ws=connect(pc("session.open",mode="terminal",columns=116,rows=30))
        wait_text(ws,b"work")
        ws.send_binary(b"""python3 -c 'import time; x=bytearray(20*1048576); stop=time.monotonic()+9; exec("while time.monotonic()<stop: pass")' && echo $((700+3710))\r""")
        seen={}
        end=time.monotonic()+8
        while time.monotonic()<end:
            item=latest()
            if item:
                assert 500<=item["intervalMs"]<=4000
                seen[item["sampled"]]=item
            time.sleep(.43)
        wait_text(ws,b"4410")
        ws.close()
        ws=None
        assert len(seen)>=2
        active=[s for s in seen.values() if s["cpuMilli"]>150 and s["memoryBytes"]>first["memoryBytes"]+16777216]
        assert len(active)>=2
        assert all(s["processes"]>first["processes"] for s in active)
        pc("session.discard",confirm=name)
        until(lambda:get()["online"])
        pc("computer.stop")
        until(lambda:get()["state"]=="stopped")
        assert get()["metrics"] is None and get()["started"] is None
        return dict(test="live-counters",runtime="runc",freshSamples=len(seen),activeSamples=len(active),
                    cpuLimitMilli=500,largestCpuMilli=max(s["cpuMilli"] for s in active),
                    idleMemoryBytes=first["memoryBytes"],peakObservedBytes=max(s["memoryBytes"] for s in active),
                    processChange=True,noHostDetails=True,clearedOnStop=True)
    finally:
        if ws: ws.close()
        item=pc("computer.get",(200,404))
        if item.get("state") not in (None,"deleted"):
            if item["owner_mode"]:
                pc("session.discard",confirm=name)
            pc("computer.delete",confirm=name)
            until(lambda:get()["state"]=="deleted")


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
