"""Check the configured launch policy and isolation of disposable guest workspaces."""

import argparse
import json
import os
import uuid

from compare import docker, options


def check(runtime, image):
    ids = []
    try:
        for _ in range(2):
            ids.append(
                docker(
                    "run",
                    "--name",
                    "pol-" + uuid.uuid4().hex[:12],
                    *options(runtime),
                    image,
                )
            )
        results = []
        for idx, cid in enumerate(ids):
            meta = json.loads(docker("inspect", cid))[0]
            hc = meta["HostConfig"]
            assert hc["Runtime"] == runtime and hc["NetworkMode"] == "none"
            assert not hc["Privileged"] and not hc["Binds"] and hc["ReadonlyRootfs"]
            assert hc["PidsLimit"] == 256 and hc["Memory"] == 1536 * 1024**2
            assert hc["NanoCpus"] == 10**9 and "ALL" in hc["CapDrop"]
            assert any(x.startswith("no-new-privileges") for x in hc["SecurityOpt"])
            result = json.loads(
                docker(
                    "exec",
                    cid,
                    "python3",
                    "-I",
                    "-c",
                    """
import json,os,socket,pathlib
p=pathlib.Path
flags={line.split(':')[0]:line.split(':')[1].strip() for line in
       p('/proc/self/status').read_text().splitlines() if ':' in line}
file=p('/work/isolation.txt')
assert not file.exists()
file.write_text('fixture')
assert file.read_text()=='fixture'
print(json.dumps(dict(uid=os.getuid(),caps=flags['CapEff'],nnp=flags['NoNewPrivs'],
    rootReadOnly=bool(os.statvfs('/').f_flag & os.ST_RDONLY),
    dockerSocketAbsent=not p('/var/run/docker.sock').exists(),
    network=[n for _,n in socket.if_nameindex()],kernel=os.uname().release,
    sysClassNet=p('/sys/class/net').exists(),filters=flags.get('Seccomp_filters'),
    pidEvents=p('/sys/fs/cgroup/pids.events').is_file(),
    isolatedScratch=True)))
""",
                )
            )
            assert result["uid"] == 1000 and int(result["caps"], 16) == 0
            assert (
                result["nnp"] == "1"
                and result["rootReadOnly"]
                and result["dockerSocketAbsent"]
            )
            assert result["network"] == ["lo"]
            results.append(result)
        return results
    finally:
        for cid in ids:
            docker("rm", "-f", cid)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--isolated", action="store_true", required=True)
    p.parse_args()
    if (
        docker("ps", "-q")
        or docker("context", "show") != "default"
        or os.getenv("DOCKER_HOST")
    ):
        raise SystemExit("Requires idle local Docker")
    image = docker(
        "image",
        "inspect",
        "shadow-computer-access:verify-chromium",
        "--format",
        "{{.Id}}",
    )
    print(json.dumps({rt: check(rt, image) for rt in ("runc", "runsc")}, indent=2))
