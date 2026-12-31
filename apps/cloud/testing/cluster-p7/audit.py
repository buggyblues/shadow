"""Run fixed identity and sibling-lifetime checks on two throwaway environments."""
import subprocess as sp
import sys
from pathlib import Path

prefix = sys.argv[1]
if not __debug__ or not prefix.startswith("sp7-") or not prefix[4:].isalnum():
    raise ValueError("expected unoptimized Python and sp7- prefix")
label = sp.check_output(["docker", "image", "inspect", "-f", '{{index .Config.Labels "shadow.p7"}}', prefix+":runner"], text=True)
assert label.strip() == prefix
for runtime in ("runc", "runsc"):
    commands = (
        ["/tools/runc", "--root=/run/runc", "--rootless=true", "run", "--no-new-keyring", "work"]
        if runtime == "runc"
        else ["/tools/runsc", "--root=/run/gvisor", "--ignore-cgroups", "--platform=systrap", "--network=none", "run", "work"]
    )
    children = []
    try:
        for tenant in ("a", "b"):
            cid = sp.check_output([
                "docker", "create", "-i", "--network=none", "--cpus=.5", "--memory=144m",
                "--memory-swap=144m", "--pids-limit=140", "--cap-add=SYS_ADMIN",
                "--cap-add=NET_ADMIN", "--security-opt=seccomp=unconfined",
                "--security-opt=apparmor=unconfined", "--security-opt=no-new-privileges",
                "--label", "shadow.p7="+prefix, "-w", "/bundle", prefix+":runner", *commands
            ], text=True).strip()
            children.append(cid)
            sp.run(["docker", "cp", str(Path("audit.sh")), cid+":/bundle/rootfs/agent.sh"], check=True)
        processes = [sp.Popen(["docker","start","-ai",cid], stdin=sp.PIPE, stdout=sp.PIPE, text=True) for cid in children]

        def exchange(proc, line):
            proc.stdin.write(line+"\n")
            proc.stdin.flush()
            return proc.stdout.readline().strip()

        for tenant, proc in zip(("a", "b"), processes):
            assert exchange(proc, tenant) == "ready"
        for tenant, proc in zip(("a", "b"), processes):
            result = exchange(proc, "verify")
            print(runtime, result, flush=True)
            assert result.startswith("verified "+tenant+" ")
        for tenant, proc, cid in zip(("a","b"), processes, children):
            assert exchange(proc, "finish") == "retained "+tenant
            assert proc.wait(timeout=10)==0
            sp.run(["docker", "rm",cid], check=True, stdout=sp.DEVNULL)
        print(runtime, "sibling retained", flush=True)
    finally:
        for cid in children:
            sp.run(["docker","rm","-f",cid], stdout=sp.DEVNULL,stderr=sp.DEVNULL)
