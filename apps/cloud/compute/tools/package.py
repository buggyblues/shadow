#!/usr/bin/env python3
"""Create a reproducible native-only development archive. Run via ./cloud package."""
import gzip
import hashlib
from io import BytesIO
import json
import os
import re
from pathlib import Path
import sys
import tarfile
import tempfile

root = Path(__file__).resolve().parents[1]
output = Path(sys.argv[1]).absolute()
target = sys.argv[2]
binaries = Path(sys.argv[3])
schema = sys.stdin.buffer.read().strip()
spec = json.loads(schema)
machine = {"x86_64-unknown-linux-gnu": 62, "aarch64-unknown-linux-gnu": 183}[target]
if not output.name.endswith(".tar.gz") or output.exists() or output.is_symlink():
    raise SystemExit("Specify a new .tar.gz output path")
contents = {}
executables = set()


def add(name, path, executable=False):
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f"Expected a regular build input for {name}")
    data = path.read_bytes()
    if name in contents or name.startswith("/") or ".." in Path(name).parts:
        raise SystemExit("Unsafe or duplicate member")
    if executable:
        executables.add(name)
    contents[name] = data


def sha(data):
    return hashlib.sha256(data).hexdigest()


for name in ("ninoid-cloud", "ninoid-guest", "ninoid-native", "ninoid-home-key", "ninoid-egress"):
    add("bin/" + name, binaries/name, True)
    body = contents["bin/" + name]
    if body[:6] != b"\x7fELF\x02\x01" or int.from_bytes(body[18:20], "little") != machine:
        raise SystemExit("Expected Linux ELF binaries for " + target)
    local_roots = {root, Path(os.environ.get("CARGO_HOME",Path.home()/".cargo")).resolve()}
    if Path.home() != Path("/"):
        local_roots.add(Path.home())
    if any((str(p)+"/").encode() in body for p in local_roots if p!=Path("/")):
        raise SystemExit(f"Local build paths leaked into {name}. Check path remapping.")

add("LICENSE", root.parents[2]/"LICENSE")
for f in ["cloud", "README.md", "images/Dockerfile", "tools/bootstrap.sh", "examples/report.py", "examples/index.html", "examples/notes.py","examples/room.py","examples/scene.py",
          "tools/db.sh", "tools/backup.sh", "tools/dispose-test.sh", "tools/smoke.sh", "tools/local-engine.sh"]:
    add(f,root/f,f=="cloud" or f.endswith(".sh"))
for f in ("browser.py", "network.sh", "Dockerfile.egress"):
    add("images/computer-access/" + f, root.parent / "images/computer-access" / f)
add("API.md", root.parents[2]/"docs/api/compute.md")
add("COMPUTER-ACCESS.md", root.parents[2]/"docs/api/computer-access.md")
# Repository navigation links are relative to the monorepo, not the extracted archive.
for doc in ("README.md", "API.md", "COMPUTER-ACCESS.md"):
    text = contents[doc].decode().replace("../../../docs/api/compute.md","API.md")
    text = text.replace("../../../docs/api/computer-access.md", "COMPUTER-ACCESS.md")
    text = text.replace("../../apps/cloud/compute/README.md","README.md")
    if doc == "COMPUTER-ACCESS.md":
        text = re.sub(r"\[([^\]]+)\]\([a-z][a-z0-9-]*\.md(?:#[^)]+)?\)", r"\1", text)
    contents[doc] = re.sub(r"\[([^\]]+)\]\((?:\.\./|evidence/|tests/)[^)]+\)",r"\1",text).encode()
# Include buildable sources for the exact binaries. Exclude working copies,
# test samples, transient cluster state, Docker caches and local configuration.
source_files = (
    "Cargo.lock", "Cargo.toml", "build.rs", "viewer-libs.txt", "viewer-rfb.sha256",
    "examples/index.html", "examples/notes.py", "examples/report.py", "examples/room.py",
    "examples/scene.py",
    "sql/access.sql", "sql/admin.sql", "sql/artifacts.sql", "sql/assets.sql", "sql/bindings.sql",
    "sql/budget.sql", "sql/client.sql", "sql/drive.sql", "sql/endpoint.sql",
    "sql/endpoint_route.sql", "sql/hosting.sql", "sql/node.sql", "sql/policy.sql",
    "sql/provision.sql", "sql/scheduler.sql", "sql/schema.sql", "sql/service.sql",
    "sql/usage.sql",
    "src/admission.rs", "src/agent_mcp.rs", "src/assets.rs", "src/bin/ninoid-guest.rs", "src/bin/ninoid-native.rs", "src/bin/ninoid-home-key.rs", "src/native/local.rs",
    "src/bin/ninoid-egress.rs", "src/egress/guest.rs", "src/egress/relay.rs",
    "src/egress/policy.rs", "src/egress/tests.rs",
    "src/bin/ninoid-plan.rs", "src/native/binary_key.rs", "src/native/personal.rs",
    "src/plan/profile.rs", "src/plan/loopback.rs", "src/plan/oauth.rs", "src/plan/registry.rs", "src/plan/service.rs",
    "src/catalog.rs", "src/cli.rs", "src/contract.rs", "src/control.rs",
    "src/control/receipts.rs", "src/endpoint.rs", "src/endpoint/http.rs", "src/engine.rs",
    "src/engine/bridge.rs", "src/engine/disk.rs", "src/engine/disk/backup.rs",
    "src/engine/disk/pool.rs", "src/engine/disk/pool/linux.rs", "src/engine/drive.rs",
    "src/engine/samples.rs", "src/engine/sources.rs", "src/fixture.rs", "src/gateway.rs",
    "src/gateway/sessions.rs", "src/guest/archive.rs", "src/guest/drive.rs", "src/guest/host.rs",
    "src/guest/relay.rs", "src/guest/schedule.rs", "src/guest/source.rs", "src/guest/ssh.rs",
    "src/guest/startup.rs", "src/guest/usage.rs", "src/guest/workspace.rs", "src/harness.rs",
    "src/hosting.rs", "src/hosting/source.rs", "src/hosting_cli.rs", "src/lib.rs", "src/main.rs",
    "src/metrics.rs", "src/native/connection.rs", "src/native/ledger.rs", "src/native/relay.rs", "src/native/usage.rs", "src/node.rs", "src/policy.rs", "src/product_bench.rs", "src/provision.rs",
    "src/scheduler.rs", "src/ssh.rs", "src/store.rs", "src/store/leader.rs",
    "src/store/managed.rs", "src/store/pulse.rs", "src/supervisor.rs", "src/supervisor/relay.rs",
    "src/terminal.rs", "src/transport.rs", "src/web_request.rs", "src/workload.rs",
    "tools/bundle-viewer.sh",
    "web/agent.js", "web/app.js", "web/computers.js", "web/index.html", "web/locales.js",
    "web/products.js", "web/releases.js", "web/scenes.svg", "web/style.css", "web/viewer.js",
)
for f in source_files:
    add("source/" + f, root / f)
libs=Path(os.environ.get("NINOID_WEB_LIBS",root.parents[2]/"packages/sdk/node_modules"))
for line in (root/"viewer-libs.txt").read_text().splitlines():
    digest, name = line.split("  ")
    if not name.startswith(("@novnc/novnc/", "@xterm/xterm/")):
        raise SystemExit("Invalid viewer module")
    member = "source/viewer-libs/"+name
    add(member,libs/name)
    if sha(contents[member])!=digest:
        raise SystemExit(f"Viewer dependency mismatch: {name}")
bundle = Path(os.environ.get("NINOID_DESKTOP_BUNDLE", root/"viewer-rfb.mjs"))
if bundle.is_file():
    add("source/viewer-rfb.mjs",bundle)
    if sha(contents["source/viewer-rfb.mjs"])!=contents["source/viewer-rfb.sha256"].decode().strip():
        raise SystemExit("Desktop bundle mismatch")
contents["openapi.json"] = schema+b"\n"
meta = {"protocol": 1, "target": target, "features": [], "profile":"release",
        "operations":len(spec["components"]["schemas"]["Request"]["oneOf"]),
        "viewer":"bundle" if bundle.is_file() else "modules", "schemaSha256": sha(schema), "cargoLockSha256":sha(contents["source/Cargo.lock"])}
contents["build.json"] = (json.dumps(meta, indent=2, sort_keys=True)+"\n").encode()
contents["SHA256SUMS"] = "".join(f"{sha(data)}  {name}\n" for name,data in sorted(contents.items())).encode()
# Hard link only into an absent target, so that an existing file is never replaced.
with tempfile.NamedTemporaryFile(dir=output.parent) as tmp:
    with gzip.GzipFile(filename="",fileobj=tmp,mode="wb",mtime=0) as compressed:
        with tarfile.open(mode="w",fileobj=compressed,format=tarfile.USTAR_FORMAT) as tar:
            for name,data in sorted(contents.items()):
                item=tarfile.TarInfo("ninoid-cloud/"+name)
                item.mode=0o755 if name in executables else 0o644
                item.size=len(data)
                tar.addfile(item,BytesIO(data))
    tmp.flush()
    os.fsync(tmp.fileno())
    os.link(tmp.name,output)
print(sha(output.read_bytes())," ",output.name,sep="")
