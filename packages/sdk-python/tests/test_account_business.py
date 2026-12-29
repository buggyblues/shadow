from pathlib import Path
import json
import re
import httpx
import pytest
from shadowob_sdk import ShadowPlatformClient

def test_business_wire_contract():
    spec = json.loads((Path(__file__).parents[2] / "contracts/account-business.v1.json").read_text())
    calls = []
    def send(request):
        calls.append(request)
        return httpx.Response(200, json={"ok": True})

    with ShadowPlatformClient("https://studio.localhost", transport=httpx.MockTransport(send)) as client:
        for op in spec["operations"]:
            method = re.sub("[A-Z]", lambda m: "_" + m[0].lower(), op["name"])
            payload = {"resourceId": "foo&bar", "capability": "use"}
            key = "d3fcb26e-103d-480a-bff1-6c154ec3ce32"
            args = [key] * op["path"].count(":")
            if "query" in op or "body" in op:
                args.append(payload)
            if op.get("multipart"):
                args.extend(["proof.txt", b"attachment proof"])
            reply = getattr(client.business, method)(*args)
            if op["response"] == "binary":
                assert isinstance(reply, bytes)
            req = calls[-1]
            assert req.method == op["method"]
            assert req.url.path == spec["base"] + re.sub(r":\w+", key, op["path"])
            assert req.headers["Origin"] == "https://studio.localhost"
            if "query" in op:
                assert req.url.params["resourceId"] == payload["resourceId"]
            if op.get("multipart"):
                assert req.headers["Content-Type"].startswith("multipart/form-data;")
                assert b'filename="proof.txt"' in req.content
                assert b"attachment proof" in req.content
                assert json.dumps(payload).encode() in req.content
            elif "body" in op:
                assert json.loads(req.content) == payload
        for path in ("..", "a/b", "%2e", "a?b", "a#b"):
            with pytest.raises(ValueError):
                client.business.get_order(path)
