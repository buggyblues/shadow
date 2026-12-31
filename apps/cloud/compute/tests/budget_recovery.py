"""Commands around an offline restore in disposable handoff-lab only.
Prepare before stopping the two managers. Verify after restoring to a fresh
sibling directory named recovery, with the project credentials still revoked.
"""
import json
import os
from pathlib import Path
import subprocess
import sys

home=Path(os.environ["NINOID_CLOUD_HOME"])
assert os.environ["NINOID_TEST_DISPOSABLE"]=="1" and home.is_absolute()
assert (home/"test-only").read_bytes()==(home/"instance").read_bytes()
assert (home.parent/"owner"/"cluster").read_text().strip()=="handoff-lab"
root=Path(__file__).resolve().parents[1]
state=home.parent/"budget-expected.json"
target=["local","--project","demo"]


def client(*args,failure=None):
    response=subprocess.run([root/"cloud","--json",*args],capture_output=True,text=True,timeout=16)
    out=json.loads(response.stdout)
    assert response.returncode==(2 if failure else 0) and out.get("error")==failure,(args[0],out.get("error"))
    return out


def rate(status,code):
    return ["cluster","offer","--version",str(status["offer"]["version"]),"--region","local",
        "--currency",code,"--vcpu","10000000","--memory-gib","5000000","--storage-gib","1000000"]


def exercise(mode):
    status=client("cluster","status")
    assert all(status[k]==0 for k in ("computers","running","pending","queued","pendingRemoval","placed"))
    cap=client("budget","get",*target)
    if mode=="prepare":
        assert home.name=="owner" and status["name"]=="handoff-lab" and not state.exists()
        assert status["offer"]["rates"] is None and cap["limitMicros"] is None
        client(*rate(status,"CNY"))
        current=client("budget","get",*target)
        assert current["activeMicros"]==0 and current["committedMicros"]>0
        expected=client("budget","set",*target,"--version",str(current["version"]),"--currency","CNY",
                        "--limit-micros",str(current["committedMicros"]))
        assert expected["availableMicros"]==0
        with state.open("x") as file:json.dump(expected,file)
        return
    assert mode=="verify" and home.name=="recovery" and status["name"]=="recovered" and status["paused"]
    assert (home/"restore.complete").read_bytes()==(home/"instance").read_bytes()
    assert (home/"instance").read_bytes()!=(home.parent/"owner"/"instance").read_bytes()
    assert status["offer"]["rates"] is None
    assert cap==json.loads(state.read_text())
    client(*rate(status,"USD"),failure="budget_currency")
    client(*rate(status,"CNY"))
    assert client("budget","get",*target)==cap
    client("budget","set",*target,"--version",str(cap["version"]),"--currency","CNY",
           "--limit-micros","0",failure="budget_below_committed")
    print(json.dumps(dict(test="budget-restore",sameMonth=True,sameLedger=True,limitRetained=True,
        pausedOnRestore=True,otherCurrencyDenied=True,belowHeldDenied=True,committedMicros=cap["committedMicros"])))


if __name__=="__main__":
    exercise(sys.argv[1])
