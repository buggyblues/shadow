"""Compare the same Git, virtualenv, WAL and 32 MiB sync workload via WSS.
Run on three empty disposable fixtures, each with the same dedicated node size
and guest image. All output comes from the synthetic benchmark, never the PTY.
"""
import base64
import json
import re
import secrets
import time
import zlib

from bounded_storage import WORK, median
from development import Machine, guard, elapsed, inventory
from native import home


def sample(pc):
    source=WORK.replace("print(json.dumps(phase))","print('quota-result='+json.dumps(phase)+'=done')")
    encoded=base64.b64encode(zlib.compress(source.encode())).decode()
    command=f"""python3 -c 'import zlib,base64;exec(zlib.decompress(base64.b64decode("{encoded}")))'"""
    assert len(command)<3800
    pc.stream.send_binary((command+"\r").encode())
    reply=b""
    while len(reply)<32000:
        data=pc.stream.recv()
        assert data and isinstance(data,bytes)
        reply+=data
        assert b"Traceback" not in reply
        match=re.search(rb"quota-result=(\{[^\r\n]*\})=done",reply)
        if match:
            row=json.loads(match.group(1))
            assert row.pop("create0444")=="ok"
            assert set(row)=={"git128Ms","venvExecMs","sqliteWal40Ms","write32SyncMs","read32Ms"}
            assert all(isinstance(x,float) and x>0 for x in row.values())
            return row
    raise RuntimeError("no benchmark receipt")


def exercise():
    guard()
    node=json.loads((home/"node.json").read_text())
    pool=node.get("disk_pool")
    if pool:
        assert pool["mib"]>=64 and pool["inodes"]>=2048
    assert not inventory()
    pc=Machine("cost-"+secrets.token_hex(5))
    try:
        start=time.monotonic()
        pc.send("computer.create",preset="development",runtime="runc")
        plan=pc.ready()
        ready=elapsed(start)
        pc.attach()
        pc.cmd('cd "$HOME" && mkdir data && test "$(df -Pm .|tail -1|awk \'{print $4}\')" -ge 60')
        sample(pc)
        rows=[sample(pc) for _ in range(7)]
        pc.cmd('test -z "$(ls -A "$HOME/data")"')
        pc.disconnect()
    finally:
        start=time.monotonic()
        pc.delete()
        removed=elapsed(start)
    assert not inventory()
    return dict(filesystem=pool["filesystem"] if pool else "docker-local",
                cpu=plan["cpu"],mem=plan["mem"],readyMs=ready,deleteMs=removed,
                warmup=1,samples=rows,median=median(rows))


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
