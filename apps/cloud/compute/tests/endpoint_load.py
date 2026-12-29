"""Compare admission policies in alternating order on one live release."""
import json
import os
from pathlib import Path
import tempfile
from edge import home, Listener, APP_DOMAIN, exercise, measure


class Policy(Listener):
    def __init__(self,path,limit,queue):
        super().__init__(path,(APP_DOMAIN,))
        self.limit=limit
        self.queue=queue
    def command(self):
        return super().command()+["--app-concurrency",str(self.limit),"--app-queue",str(self.queue)]


def pair(path):
    runs=[]
    def compare(_server):
        variants=[(24,0),(24,40),(8,56),(4,60)]
        for i in range(len(variants)):
            for limit,queue in variants[i:]+variants[:i]:
                with Policy(path,limit,queue) as server:
                    assert server.call()[2]==b"v1 /version"
                    measure(server,8,2)
                    pre=server.stats()[1]
                    result=measure(server,64,5)
                    # Preserve all successful latency values in microseconds.
                    # Rejections have their own count and no success latency.
                    timings=[v for status,v in result.pop("samples") if status==200]
                    runs.append(dict(trial=i+1,limit=limit,queue=queue,prePssKiB=pre,
                                     successUs=timings,**result))
                    print(f'{i+1} {limit}/{queue} {result["ok"]}/{result["clients"]*result["rounds"]} '
                          f'{result["okPerSecond"]}/s p95={result["p95us"]}us',file=__import__("sys").stderr,flush=True)
    # The same application, cert, grant, controller and database remain live.
    # Only the worker bounds on fresh TLS listeners change.
    checks=exercise(path,inspect=compare)
    assert checks["projectRevoked"] and checks["stopRevoked"] and checks["keepAliveRevoked"]
    return dict(realTls=True,oneVersion=True,allRevoked=True,loopbackOnly=True,rounds=4,runs=runs)

if __name__=="__main__":
    assert os.environ.get("NINOID_TEST_DISPOSABLE")=="1"
    with tempfile.TemporaryDirectory(prefix="endpoint-load-",dir=home.parent) as d:
        print(json.dumps(pair(Path(d)),sort_keys=True,separators=(",",":")))
