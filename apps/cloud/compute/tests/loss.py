"""Single-VM partition exercise. No host or Docker daemon restart."""
import json
import os
import secrets
import subprocess
import time

from native import checked, docker, home, instance, project, root, run, until

children = {}
binary = os.environ["NINOID_CLOUD_BIN"]
pc = "lease-" + secrets.token_hex(4)
key = "receipt-" + secrets.token_hex(6)
report = {}


def start(role):
    assert role not in children
    with (home / "loss.log").open("ab") as logfile:
        children[role] = subprocess.Popen([binary, "service", role], stdin=subprocess.DEVNULL,
                                          stdout=logfile, stderr=logfile)


def kill(role):
    child = children.pop(role)
    child.kill()
    child.wait(timeout=10)


def container():
    c = project("computer", "get", pc)
    assert c["online"]
    env = f'c{c["id"]}-g{c["generation"]}'
    return checked(f"{instance}-vm1-{env}", env)["Id"]


def repair():
    until(lambda: project("computer", "get", pc)["state"] == "failed")
    project("computer", "stop", pc, "--wait")
    project("computer", "start", pc, "--wait")
    assert "marker" in project("files", "list", pc)["result"]


def loss(role, deadline):
    cid = container()
    when = time.monotonic()
    kill(role)
    if role == "node":
        until(lambda: not project("computer", "get", pc)["online"])
        project("task", "run", pc, "file.list", "--key", key + "-offline", error="offline")
    until(lambda: docker("inspect", "-f", "{{.State.Running}}", cid) == "false", timeout=deadline)
    ms = round((time.monotonic() - when) * 1000)
    code = int(docker("inspect", "-f", "{{.State.ExitCode}}", cid))
    if role == "node":
        assert code == 75
    report[role + "LostStopMs"] = ms
    report[role + "LossExitCode"] = code
    start(role)
    repair()
    assert container() != cid


assert not (home / "fixture-only").exists()
subprocess.run(["bash", root / "tools/db.sh", "start"], check=True)
subprocess.run([binary, "service", "migrate"], check=True)
try:
    for role in ("controller", "scheduler", "node"):
        start(role)
    until(lambda: run("cluster", "status")["nodes"] == 1)
    assert run("cluster", "status")["placed"] == 0
    current = project("computer", "create", pc, "--runtime", "runc", "--wait")
    project("files", "put", pc, "marker", "-", "--key", key + "-file", stdin=b"persist")
    victim = container()
    submitted = project("task", "run", pc, "agent.verify", "--key", key, "--detach")
    jid = str(submitted["id"])
    until(lambda: project("task", "get", jid)["state"] == "running")
    time.sleep(.4)
    docker("kill", victim)
    until(lambda: project("task", "get", jid)["state"] == "unknown")
    repair()
    replay = project("task", "run", pc, "agent.verify", "--key", key, "--detach")
    assert replay["id"] == submitted["id"] and replay["state"] == "unknown" and replay["replayed"]
    report["unknownNotRescheduled"] = True
    loss("controller", 30)
    loss("node", 90)
    assert project("computer", "get", pc)["generation"] == current["generation"] + 3
    report["workspacePreserved"] = True
    project("computer", "delete", pc, "--confirm", pc, "--wait")
    assert run("cluster", "status")["placed"] == 0
    print(json.dumps(report, sort_keys=True))
finally:
    for role in list(children):
        kill(role)
