"""Paired *offline* control on a disposable Linux loop filesystem.
Pass a private lab directory with 'control' and 'limited' subdirectories. Both
must be empty, on the same test mount. Never point this at a managed slot.
"""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys

from bounded_storage import WORK, median


def pair(root):
    assert os.environ["NINOID_TEST_DISPOSABLE"]=="1" and os.geteuid()!=0
    assert root.is_absolute() and root==root.resolve() and root.name=="pair"
    marker=root.parent/"instance"
    assert marker.is_file() and marker.read_bytes()==Path("/etc/machine-id").read_bytes()
    image=subprocess.check_output(["docker","image","inspect",os.environ["NINOID_TEST_IMAGE"],"-f","{{.Id}}"],text=True).strip()
    assert image.startswith("sha256:") and len(image)==71
    results={}
    for fs in ("ext4","xfs"):
        base=root/fs
        assert base.is_mount() and base.resolve()==base
        assert subprocess.check_output(["findmnt","-n","-M",base,"-o","SOURCE"],text=True).strip().startswith("/dev/loop")
        assert not (base/"ninoid-pool.json").exists()
        paths=[base/"control",base/"limited"]
        for path in paths:
            mode=path.lstat()
            assert path.resolve()==path and stat.S_ISDIR(mode.st_mode) and mode.st_uid==1000
            assert mode.st_dev==base.stat().st_dev and not path.is_mount()
        def trial(bounded):
            # Recheck the effective limits *inside* the exact namespace doing I/O.
            code="""import os
s=os.statvfs('/workspace')
assert (s.f_blocks*s.f_frsize==64*2**20 and s.f_files==4096)=="""+str(bounded)+"""
assert not os.listdir('/workspace')
os.mkdir('/workspace/data')
"""+WORK+"""
os.chdir('/workspace')
os.rmdir('data')
"""
            cmd=["docker","run","--pull=never","--rm","--network=none","--user=1000:1000",
                 "--read-only","--cap-drop=ALL","--security-opt=no-new-privileges","--log-driver=none",
                 "--memory=384m","--memory-swap=384m","--cpus=0.75","--pids-limit=64",
                 "--tmpfs=/tmp:rw,nodev,nosuid,size=24m","--mount",f"type=bind,src={paths[bounded]},target=/workspace,bind-recursive=disabled",
                 "--entrypoint=python3",image,"-c",code]
            x=json.loads(subprocess.check_output(cmd,timeout=30))
            assert x.pop("create0444")=="ok" and x["git128Ms"] and x["sqliteWal40Ms"]
            return x
        pairs=[]
        for turn in range(11):
            row={}
            for bounded in ([False,True] if turn%2 else [True,False]):
                row["limited" if bounded else "control"]=trial(bounded)
            if turn: pairs.append(row)
        results[fs]=dict(pairs=pairs,warmupPairs=1,
                         control=median([r["control"] for r in pairs]),
                         limited=median([r["limited"] for r in pairs]))
    return results


if __name__=="__main__":
    print(json.dumps(pair(Path(sys.argv[1])),sort_keys=True))
