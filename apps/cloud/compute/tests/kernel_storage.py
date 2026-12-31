"""Disposable two-slot Linux quota pool. Real HTTPS, WSS terminal and node.
Requires a private runc node with >=1500m CPU / 768 MiB and a project quota
of at least three machines. Never fill an arbitrary filesystem to test it.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import secrets
import shlex
import time

from development import Machine, elapsed, guard, inventory
from native import home, run
from sessions import rpc


def script(pc, source):
    return pc.cmd("cd \"$HOME\" && python3 -c " + shlex.quote("exec(" + repr(source) + ")"))


def exercise():
    guard()
    config=json.loads((home/"node.json").read_text())
    pool=config["disk_pool"]
    assert pool["filesystem"] in ("ext4","xfs") and pool["slots"]==2
    assert 32<=pool["mib"]<=128 and 256<=pool["inodes"]<=8192
    limit=pool["mib"]*2**20
    inodes=pool["inodes"]
    before=inventory()
    assert not before
    info=run("disk-pool","check",pool["root"])
    assert info["verified"] and info["id"]==pool["id"]
    names=[Machine("quota-"+secrets.token_hex(5)) for _ in range(13)]
    admitted=[]
    def create(pc):
        return pc.send("computer.create",(200,429),preset="development",runtime="runc")
    def usage(pc, predicate):
        def match(row):
            assert not {"disk_slot","disk_node","disk_pool","disk_key"}&row.keys()
            x=row.get("homeUsage")
            if not x or "usedBytes" not in x:
                return False
            assert x["limitBytes"]==limit and x["limitInodes"]==inodes
            assert 0<=x["usedBytes"]<=limit and 0<=x["usedInodes"]<=inodes
            return predicate(x)
        return pc.wait(match,30)["homeUsage"]
    result={"filesystem":pool["filesystem"],"limitBytes":limit,"limitInodes":inodes}
    try:
        with ThreadPoolExecutor(max_workers=12) as workers:
            started=time.monotonic()
            entries=list(workers.map(create,names[:12]))
            result["admit12Ms"]=elapsed(started)
        admitted=[pc for pc,row in zip(names,entries) if "error" not in row]
        result["granted"]=len(admitted)
        result["limited"]=sum(x.get("error")=="disk_pool_full" for x in entries)
        assert (result["granted"],result["limited"])==(2,10),result
        first,other=admitted
        for pc in admitted:
            pc.ready()
            assert "error" not in create(pc)
            pc.attach()
            # Independently check statvfs from inside both unprivileged mounts.
            script(pc,f"""import os
s=os.statvfs('.')
assert os.geteuid()==1000 and os.getcwd()=='/workspace'
assert s.f_blocks*s.f_frsize=={limit} and s.f_files=={inodes}
assert not os.path.exists('/var/run/docker.sock')
""")
        assert len(inventory())==2
        def reserved():
            node,=run("nodes","list")["items"]
            assert "disk_pool" not in node and set(node["diskCapacity"])=={"mib","slots","inodes","reserved"}
            return node["diskCapacity"]["reserved"]
        assert reserved()==2
        script(first,"""import os
with open('first-only','w') as f: f.write('initial')
os.truncate('first-only',7)
os.symlink('/usr/bin','link')
os.mkdir('secret')
with open('secret/value','w') as f:f.write('private')
os.chmod('secret',0)
""")
        # Limit the workload itself even if the kernel stops enforcing quotas.
        result["writeAndSyncMs"]=script(first,f"""import os,errno
data=b'x'*1048576
try:
 with open('full','wb',0) as f:
  for i in range({pool['mib']+2}):f.write(data)
  os.fsync(f.fileno())
except OSError as e:
 assert e.errno in (errno.ENOSPC,errno.EDQUOT)
else:raise AssertionError('bytes')
assert {limit}*0.85<=os.stat('full').st_size<={limit}
""")
        filled=usage(first,lambda x:x["usedBytes"]>limit*.85)
        result["peakBytes"]=filled["usedBytes"]
        result["otherFsyncMs"]=script(other,"""import os,sqlite3
assert not os.path.exists('first-only')
db=sqlite3.connect('work.db')
db.execute('CREATE TABLE IF NOT EXISTS receipts(id INTEGER PRIMARY KEY, value TEXT)')
db.execute("INSERT INTO receipts(value) VALUES('intact')")
db.commit()
assert db.execute('pragma integrity_check').fetchone()==('ok',)
db.close()
""")
        first.cmd('cd "$HOME" && rm full && sync -f .')
        usage(first,lambda x:x["usedBytes"]<2**20)
        result["createUntilInodeLimitMs"]=script(first,f"""import os,errno
os.mkdir('small')
try:
 for i in range({inodes+2}):
  with open('small/'+str(i),'x'):pass
except OSError as e:
 assert e.errno in (errno.ENOSPC,errno.EDQUOT)
else:raise AssertionError('inodes')
assert i>{inodes}*.9
""")
        filled=usage(first,lambda x:x["usedInodes"]>inodes*.9)
        result["peakInodes"]=filled["usedInodes"]
        result["bytesAtInodeLimit"]=filled["usedBytes"]
        first.cmd('cd "$HOME" && rm -r small && sync -f .')
        usage(first,lambda x:x["usedInodes"]<100)
        first.release()
        first.send("computer.sleep")
        first.wait(lambda row:row["state"]=="sleeping")
        assert create(names[-1])["error"]=="disk_pool_full"
        assert all(o["preset"]!="development" for o in rpc("computer.options")["items"])
        assert reserved()==2
        result["sleepRetainedSlot"]=True
        first.send("computer.start")
        first.ready()
        first.attach()
        first.cmd('test "$(cat "$HOME/first-only")" = initial')
        first.disconnect()
        start=time.monotonic()
        first.delete()
        result["deleteMs"]=elapsed(start)
        assert reserved()==1
        new=names[-1]
        assert "error" not in create(new)
        admitted.append(new)
        new.ready()
        new.attach()
        new.cmd('cd "$HOME" && test -z "$(ls -A)" && echo replacement > second && sync -f .')
        result["cleanReuse"]=True
        script(other,"""import sqlite3
assert sqlite3.connect('work.db').execute('SELECT value FROM receipts').fetchone()==('intact',)
""")
        result["otherDatabaseIntact"]=True
    finally:
        for pc in names:
            pc.delete()
    assert inventory()==before
    assert reserved()==0
    result["adminSlotsVerified"]=True
    result["noLeftoverVolumes"]=True
    return result


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
