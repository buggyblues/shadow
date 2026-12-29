import json

import httpx
import pytest

from shadowob_sdk import ShadowPlatformClient


def test_hosted_app_and_community_are_one_account_with_distinct_publication_steps():
    calls = []

    def handle(req):
        assert req.headers["origin"] == "https://hub.example.test"
        assert "authorization" not in req.headers
        if calls:
            assert req.headers["cookie"] == "test_session=one"
        calls.append((req.method, req.url.path, req.url.params, req.headers,
                      json.loads(req.content) if req.content else None))
        return httpx.Response(200, json={}, headers={"set-cookie": "test_session=one; Path=/; Secure"})

    with ShadowPlatformClient("https://hub.example.test", transport=httpx.MockTransport(handle)) as client:
        source = {"type": "workspace", "workspaceId": "w", "revision": 7, "path": "dist"}
        client.create_hosted_app({"title": "Fixture", "kind": "game", "source": source})
        assert calls[-1][4]["source"] == source
        client.list_hosted_apps("a", kind="game", limit=3)
        assert dict(calls[-1][2]) == {"after": "a", "kind": "game", "limit": "3"}
        client.get_hosted_app("a")
        client.publish_hosted_app("a")
        assert calls[-1][:2] == ("POST", "/api/v1/hosted-apps/a/publish")
        client.create_note({"gameReleaseId": "a"}, client_id="draft-1")
        assert calls[-1][4] == {"clientId": "draft-1", "gameReleaseId": "a"}
        client.get_note("n")
        client.publish_note("n", 1)
        assert calls[-1][3]["If-Match"] == '"1"'
        client.list_playbreak("cursor", limit=2)
        assert dict(calls[-1][2]) == {"cursor": "cursor", "limit": "2"}
        client.report_note("n", "unsafe")
        assert calls[-1][4] == {"reason": "unsafe"}
        client.list_note_reports()
        client.resolve_note_report("case")
        assert calls[-1][:2] == ("PUT", "/api/v1/notes/reports/case/resolve")
        client.unpublish_note("n", 2)
        client.update_note("n", 3, {"gameReleaseId": None})
        assert calls[-1][4] == {"gameReleaseId": None}
        client.delete_hosted_app("a")
        assert calls[-1][:2] == ("DELETE", "/api/v1/hosted-apps/a")
        with pytest.raises(ValueError):
            client.delete_hosted_app("../other")
        with pytest.raises(ValueError):
            client.publish_note("n", 0)
