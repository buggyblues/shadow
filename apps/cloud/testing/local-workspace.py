"""Optional live Python SDK check driven by local-infrastructure.mjs via stdin."""

import hashlib
import io
import json
import ssl
import sys
from pathlib import Path
from uuid import uuid4

import httpx

from shadowob_sdk import ShadowPlatformClient

HOST = "api.ninoid.test"
ORIGIN = f"https://{HOST}:18443"


class LocalTransport(httpx.HTTPTransport):
    """Route the isolated host to loopback, preserving its Host header, SNI and CA."""

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        if (request.url.scheme, request.url.host, request.url.port) != ("https", HOST, 18443):
            raise ValueError("Unexpected test origin")
        return super().handle_request(
            httpx.Request(
                request.method,
                request.url.copy_with(host="127.0.0.1"),
                headers=request.headers,
                stream=request.stream,
                extensions={**request.extensions, "sni_hostname": HOST},
            )
        )


def verify(client, options):
    assert client.me()["id"] == options["actor"]
    before = client.get_sandbox_usage()
    source = options["workspaceId"]
    snapshot = client.get_sandbox_workspace(source, 4)
    asset, = snapshot["objects"]
    chunks = client.download_sandbox_file(source, 4, asset["name"])
    payload = b"".join(chunks)
    assert len(payload) == asset["bytes"]
    assert hashlib.sha256(payload).hexdigest() == asset["sha256"]
    target = client.create_sandbox_workspace("QA-" + str(uuid4()))["workspaceId"]
    path = "目录/round trip.bin"
    assert client.upload_sandbox_file(target, 1, path, io.BytesIO(payload))["revision"] == 2
    assert client.delete_sandbox_file(target, 2, path)["revision"] == 3
    assert client.restore_sandbox_workspace(target, 3, 2)["revision"] == 4
    assert b"".join(client.download_sandbox_file(target, 4, path)) == payload
    assert [v["revision"] for v in client.list_sandbox_history(target)["items"]] == [4, 3, 2, 1]
    usage = client.get_sandbox_usage()
    assert usage["bytes"] == before["bytes"]
    assert usage["objects"] == before["objects"]
    assert usage["versions"] == before["versions"] + 4
    return {"workspaceId": target, "sha256": asset["sha256"], "path": path}


def main():
    if not __debug__:
        raise RuntimeError("Enable test assertions")
    options = json.load(sys.stdin)
    context = ssl.create_default_context(cafile=Path(options["root"]) / "local-ca.pem")
    with ShadowPlatformClient(ORIGIN, transport=LocalTransport(verify=context)) as client:
        client.sign_in(options["email"], options["password"])
        try:
            result = verify(client, options)
        finally:
            client.sign_out()
        assert client.session() is None
    print(json.dumps(result))


if __name__ == "__main__":
    main()
