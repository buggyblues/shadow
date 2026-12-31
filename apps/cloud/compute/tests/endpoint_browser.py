"""Paired with endpoint-browser.mjs over explicitly forwarded loopback TLS.
Only the temporary certificate's public-key pin and listener port are printed.
"""
import base64
import hashlib
import json
from pathlib import Path
import select
import subprocess
import sys
import tempfile
from edge import home, exercise

def inspect(server):
    pem=subprocess.check_output(["openssl","x509","-in",server.path/"cert.pem","-pubkey","-noout"])
    spki=subprocess.check_output(["openssl","pkey","-pubin","-outform","DER"],input=pem)
    pin=base64.b64encode(hashlib.sha256(spki).digest()).decode("ascii")
    print(json.dumps(dict(port=server.port,pin=pin)),flush=True)
    assert select.select([sys.stdin],[],[],85)[0], "browser timeout"
    assert sys.stdin.readline().rstrip()=="done","probe failed"

if __name__=="__main__":
    with tempfile.TemporaryDirectory(prefix="endpoint-browser-",dir=home.parent) as d:
        record=exercise(Path(d),inspect=inspect)
        assert record["projectRevoked"] and record["stopRevoked"] and record["recheckedInFlight"]
        print(json.dumps(dict(disposed=True)),flush=True)
