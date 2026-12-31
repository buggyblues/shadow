"""Dedicated Linux volume accounting, real terminal and controller permissions."""
import json
import secrets
import time

from development import Machine, guard, elapsed, inventory


def exercise():
    guard()
    before=inventory()
    pc=Machine('meter-'+secrets.token_hex(4))
    def sample(predicate):
        def matches(row):
            value=row["homeUsage"]
            assert "usage" not in (row.get("homeService") or {})
            if not value:
                return False
            assert set(value)=={"allocatedBytes","logicalBytes","files","partial","sampled","limitBytes"}
            assert value["limitBytes"] is None and value["files"]<=32768
            return predicate(value)
        return pc.wait(matches,28)["homeUsage"]
    try:
        pc.send("computer.create",preset="development",runtime="runc")
        pc.ready()
        pc.attach()
        start=time.monotonic()
        pc.cmd('cd "$HOME" && dd if=/dev/zero of=real bs=1M count=8 conv=fsync 2>/dev/null && ln real alias && truncate -s 384M sparse && ln -s /usr external && mkdir private && mkfifo fifo')
        first=sample(lambda x:not x["partial"] and x["logicalBytes"]>=392*2**20)
        assert first["allocatedBytes"]>=8*2**20 and first["allocatedBytes"]<9*2**20, first
        assert first["logicalBytes"]<393*2**20 and first["files"]<10,first
        delta=elapsed(start)
        pc.cmd('cd "$HOME" && echo hidden >private/secret && chmod 000 private')
        sample(lambda x:x["partial"])
        pc.cmd('cd "$HOME" && chmod 700 private && rm sparse && rm real')
        linked=sample(lambda x:not x["partial"] and x["logicalBytes"]<9*2**20)
        assert linked["allocatedBytes"]>=8*2**20
        pc.cmd('cd "$HOME" && rm alias')
        cleaned=sample(lambda x:not x["partial"] and x["allocatedBytes"]<2**20)
        pc.release()
        sample(lambda x:x["sampled"]!=cleaned["sampled"] and x["allocatedBytes"]<2**20)
        pc.send("computer.sleep")
        off=pc.wait(lambda x:x["state"]=="sleeping")
        assert off["homeUsage"] is None
        pc.delete()
        assert pc.get()["homeUsage"] is None and inventory()==before
        return dict(runtime="runc",logicalBytes=first["logicalBytes"],allocatedBytes=first["allocatedBytes"],
                    freshMs=delta,removedBytes=linked["allocatedBytes"]-cleaned["allocatedBytes"],
                    permissionMarkedPartial=True,hardLinkCountedOnce=True,externalLinkNotFollowed=True,
                    fifoDidNotBlock=True,staleHidden=True,quotaNotAdvertised=True,noPrivateNames=True)
    finally:
        pc.delete()


if __name__=="__main__":
    print(json.dumps(exercise(),indent=2))
