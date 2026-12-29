"""One bounded allocation beyond a guest's 224 MiB cgroup, in a disposable VM only."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import time

from native import checked, home, instance

from shared_node import (TENANTS, NAME, batch, expect, guard, inspect, isolate, ms, pc,
                         readback, ready, run, status, terminal, until)


def exercise():
    if os.environ.get("NINOID_TEST_GUEST_MEMORY_LIMIT") != "1":
        raise SystemExit("Explicit memory limit test opt-in required")
    guard()
    for t in TENANTS:
        pc(t, "computer.create", runtime="systrap", mem=224, cpu=500)
    groups = {t: inspect(t) for t in TENANTS}
    isolate()
    pc("north", "computer.hold")
    ws = terminal("north")
    expect(ws, b"work")
    group = groups["north"]
    stats = group / "memory.events"
    def counters():
        return {k: int(n) for k,n in (s.split() for s in stats.read_text().splitlines())}
    free_kib = int(next(r.split()[1] for r in Path("/proc/meminfo").read_text().splitlines()
                        if r.startswith("MemAvailable:")))
    # Fail closed if the test VM or its cgroups no longer match the declared budget.
    assert free_kib >= 650*1024 and (group / "memory.max").read_text().strip() == str(224*1048576)
    assert (group / "memory.swap.max").read_text().strip() == "0" and not counters()["oom"]
    start = time.monotonic()
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            peer = pool.submit(batch, {"south":groups["south"]}, ("south",), "peer", 24)
            time.sleep(.08)
            ws.send_binary(b"python3 -c 'x=bytearray(232*1024*1024); print(len(x))'\r")
            worst = counters()
            while ms(start) < 5000:
                try:
                    worst = counters()
                except FileNotFoundError:
                    break
                if worst["oom_kill"]:
                    break
                time.sleep(.005)
            observed = ms(start)
            row = peer.result()
    finally:
        ws.close()
    assert inspect("south") == groups["south"]
    readback("south", "same.txt", b"south")
    assert worst["oom_kill"] >= 1 and worst["oom"] >= 1
    def failed():
        c = pc("north", "computer.get")
        return c if c["state"] == "failed" else None
    c = until(failed)
    diagnosed = ms(start)
    env = f'c{c["id"]}-g{c["generation"]}'
    detail = checked(f"{instance}-vm1-{env}", env)
    assert detail["State"]["OOMKilled"] and not detail["State"]["Running"]
    assert c["issue"] == "guest_oom" and not c["online"] and c["owner_mode"], c["issue"]
    version = {k: c[k] for k in ("id", "generation", "workspace_seq")}
    assert pc("north","session.discard",400,confirm="wrong",ifMatch=version)["error"] == "confirmation_required"
    for k in version:
        stale = {**version, k: version[k] + 1}
        assert pc("north","session.discard",409,confirm=NAME,ifMatch=stale)["error"] == "stale_target"
    assert pc("north","computer.get")["state"] == "failed"
    return dict(peer=row, oomCount=worst["oom"], kills=worst["oom_kill"], observedMs=observed,
                detectedByMs=diagnosed, dockerConfirmed=True, guestOom=True, peerIntact=True,
                nameCheck=True, staleGuards=3), version, groups


def recover(version, groups):
    begin = time.monotonic()
    run("computer","discard",NAME,"--confirm",NAME,"--id",str(version["id"]),
        "--generation",str(version["generation"]),"--workspace-seq",str(version["workspace_seq"]),
        profile="north")
    again = until(lambda: ready("north"))
    assert again["id"] == version["id"] and again["generation"] == version["generation"] + 1
    assert not again["owner_mode"] and not again["issue"] and inspect("north") != groups["north"]
    readback("north", "same.txt", b"north")
    elapsed = ms(begin)
    assert inspect("south") == groups["south"]
    readback("south", "same.txt", b"south")
    for t in TENANTS:
        run("computer", "delete", NAME, "--confirm", NAME, "--wait", profile=t)
    assert not status()["placed"] and not status()["computers"]
    return elapsed


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--console", action="store_true", help="Leave this test case for the live browser rehearsal")
    parser.add_argument("--finish-console", action="store_true", help="Validate the recovered session and clean up")
    options = parser.parse_args()
    case = home / "memory-case.json"
    if options.finish_console:
        import shared_node as harness
        if not __debug__ or os.environ.get("NINOID_TEST_DISPOSABLE") != "1":
            raise SystemExit("Disposable home required")
        assert (home / "cluster").read_text().strip() == "shared-x" and not options.console
        saved = json.loads(case.read_text())
        NAME = harness.NAME = saved["computer"]
        assert NAME.startswith("lab-") and len(NAME) == 14
        for t in TENANTS:
            c = ready(t)
            assert c and not c["owner_mode"] and c["tenant"] == t and c["project"] == "work"
            assert c["id"] == saved["ids"][t] and c["generation"] == (2 if t == "north" else 1)
            readback(t, "same.txt", t.encode())
        for t in TENANTS:
            run("computer", "delete", NAME, "--confirm", NAME, "--wait", profile=t)
        assert not status()["computers"] and not status()["placed"]
        case.unlink()
        print("Both saved files verified. Disposable test computers removed.")
        raise SystemExit(0)
    assert not case.exists()
    result, version, groups = exercise()
    if options.console:
        assert version["generation"] == 1
        with case.open("x") as stream:
            json.dump(dict(computer=NAME, version=version, ids={
                t: pc(t,"computer.get")["id"] for t in TENANTS}), stream)
        print("Ready for shared_memory_console.mjs")
        raise SystemExit(0)
    result.update(test="shared-memory", hostCount=1, guestMiB=224, allocationMiB=232,
                  recoveredMs=recover(version, groups), savedFile=True, newGeneration=True, cleaned=True)
    print(json.dumps(result, sort_keys=True))
