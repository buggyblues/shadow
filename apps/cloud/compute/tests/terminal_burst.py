"""Single-byte input with a real PTY across the TLS tunnel. Disposable project only."""
import json
import os
import secrets
import time
import websocket
from sessions import connect, rpc, until, wait_text


def exercise():
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    name="keys-"+secrets.token_hex(4)
    def pc(op,expected=200,**kw):
        return rpc(op,expected,computer=name,**kw)
    def ready():
        x=pc("computer.get")
        return x if x["online"] and x["state"]=="ready" else None
    current=None
    samples=[]
    try:
        pc("computer.create",runtime="runc",preset="terminal")
        until(ready)
        pc("computer.hold")
        for round_id in range(4):
            if current:
                current.close()
                time.sleep(.6)
            current=connect(pc("session.open",mode="terminal"))
            wait_text(current,b"work")
            for size in (96,256,512,1024):
                # Prefix control-U drops a half-entered line after a previous disconnect.
                # Validate payload length and the marker without matching input echo.
                marker=711001+round_id*10+len(samples)
                line=("\x15v="+"q"*size+";echo $((${#v}+"+str(marker)+"))\r").encode()
                started=time.monotonic()
                try:
                    for b in line:
                        current.send_binary(bytes([b]))
                    wait_text(current,str(marker+size).encode())
                    code="ok"
                except (websocket.WebSocketException,AssertionError,OSError):
                    code="disconnected"
                samples.append(dict(ordinal=round_id,bytes=len(line),payload=size,outcome=code,
                                    elapsedMs=round((time.monotonic()-started)*1000)))
                if code!="ok":
                    break
        return dict(test="terminal-burst",runtime="runc",singleByteFrames=True,rounds=4,
                    samples=samples,completed=sum(x["outcome"]=="ok" for x in samples),
                    disconnected=sum(x["outcome"]!="ok" for x in samples))
    finally:
        if current:
            current.close()
        status=pc("computer.get",(200,404))
        if "state" in status:
            if status["owner_mode"]:
                pc("session.discard",confirm=name)
            pc("computer.delete",confirm=name)
            until(lambda:pc("computer.get")["state"]=="deleted")


if __name__=="__main__":
    print(json.dumps(exercise(),sort_keys=True))
