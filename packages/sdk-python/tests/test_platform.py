import json
import httpx
import pytest
from shadowob_sdk import ShadowPlatformClient


def test_first_party_workspaces_and_compute_preserve_session_and_file_bytes():
    data = b"\x00\xff\x81\r"
    paths = []

    def handle(request):
        assert request.headers["origin"] == "https://api.example.test"
        assert "authorization" not in request.headers
        path = request.url.path
        paths.append(path)
        if path.endswith("/file"):
            assert request.url.params["path"] == "目录/a b.bin"
            if request.method == "GET":
                return httpx.Response(200, content=data)
            assert request.headers["content-type"] == "application/octet-stream"
            assert request.content == data
        if path.endswith("/restore"):
            assert json.loads(request.content) == {"revision": 2, "from": 1}
        if path.endswith("/sandbox-jobs"):
            assert request.headers["idempotency-key"] == "job"
        if path.endswith("/hostings"):
            assert request.headers["idempotency-key"] == "host"
        return httpx.Response(200, json={"revision": 2})

    with ShadowPlatformClient("https://api.example.test", transport=httpx.MockTransport(handle)) as client:
        client.create_sandbox_workspace("Test")
        client.upload_sandbox_file("one", 1, "目录/a b.bin", data)
        assert b"".join(client.download_sandbox_file("one", 2, "目录/a b.bin")) == data
        client.restore_sandbox_workspace("one", 2, 1)
        client.submit_sandbox_job(task="text-stats", input="test", idempotency_key="job")
        client.create_hosting("test", "release", "host")
        client.publish_computer_app("pc", 0, 1)
        client.change_sandbox_paths("one", 3, {"action": "mkdir", "path": "Notes"})
        with pytest.raises(ValueError):
            client.get_sandbox_workspace("..")
        with pytest.raises(ValueError):
            client.get_hosting("a/b")
    assert paths == ["/api/cloud/" + p for p in (
        "sandbox-workspaces", "sandbox-workspaces/one/file", "sandbox-workspaces/one/file",
        "sandbox-workspaces/one/restore", "sandbox-jobs", "hostings", "computers/pc/app", "sandbox-workspaces/one/paths",
    )]


def test_project_directory_filters_and_account_grants():
    calls = []

    def handle(request):
        calls.append((request.url.path, dict(request.url.params)))
        if request.url.path == "/api/v1/me/permissions":
            return httpx.Response(200, json={"role": "member", "grants": {"workspaces": True}})
        return httpx.Response(200, json={"items": [], "selected": None, "nextCursor": None})

    with ShadowPlatformClient("https://example.test", transport=httpx.MockTransport(handle)) as client:
        assert client.permissions()["grants"]["workspaces"]
        client.list_project_services()
        page = client.list_project_services("last", q="草稿 50%&", selected="a:b", limit=20)
        assert page["selected"] is None
    assert calls == [
        ("/api/v1/me/permissions", {}),
        ("/api/v1/project-services", {}),
        ("/api/v1/project-services", {"after": "last", "q": "草稿 50%&", "selected": "a:b", "limit": "20"}),
    ]


def test_first_party_cookie_and_service_calls():
    def handle(request):
        assert request.headers["origin"] == "https://example.test"
        assert "authorization" not in request.headers
        path = request.url.path
        if path == "/api/auth/sign-in/email":
            assert json.loads(request.content)["rememberMe"] is False
            return httpx.Response(200, json={"token": ""}, headers={
                "set-cookie": "__Host-shadow-session-token=fixture; Path=/; HttpOnly; Secure; SameSite=Lax"
            })
        if path == "/api/v1/session" and "cookie" not in request.headers:
            return httpx.Response(200, content=b"null")
        assert request.headers["cookie"] == "__Host-shadow-session-token=fixture"
        if path == "/api/v1/project-services/x/channels/general/messages":
            assert json.loads(request.content) == {"clientId": "event", "content": "Hi"}
            return httpx.Response(200, json={"id": "m"})
        if path == "/api/v1/project-services/x/computer":
            assert json.loads(request.content) == {"computerId": None}
        return httpx.Response(200, json={"success": True})

    with ShadowPlatformClient("https://example.test", transport=httpx.MockTransport(handle)) as client:
        assert client.session() is None
        client.sign_in("user@example.test", "fixture", remember_me=False)
        assert client.send_project_channel_message("x","general", "event", "Hi")["id"] == "m"
        client.associate_computer("x", None)
        with pytest.raises(ValueError):
            client.project_channel_messages("..","general")
        client.sign_out()
        assert client.session() is None


@pytest.mark.parametrize("url", ["http://example.test", "https://example.test/other",
                                 "https://user@example.test", "https://example.test?token=x"])
def test_rejects_unsafe_endpoints(url):
    with pytest.raises(ValueError):
        ShadowPlatformClient(url)


def test_desktop_oauth_uses_browser_challenge_not_a_provider_token():
    calls = []

    def handle(request):
        calls.append((request.url.path, json.loads(request.content) if request.content else {}))
        assert "authorization" not in request.headers
        return httpx.Response(200, json={})

    with ShadowPlatformClient("https://api.example.test", transport=httpx.MockTransport(handle)) as client:
        client.sign_in_methods()
        client.begin_sign_in("google")
        client.desktop_sign_in_code()
        client.finish_sign_in("00112233")

    assert [path for path, _ in calls] == [
        "/api/auth/methods", "/api/auth/federation/start",
        "/api/auth/federation/device", "/api/auth/federation/finish"
    ]
    assert calls[1][1]["desktop"] is True and calls[1][1]["provider"] == "google"
    assert calls[-1][1] == {"proof": "00112233"}
