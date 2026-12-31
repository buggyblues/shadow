import json

import httpx
import pytest

from shadowob_sdk import ShadowPlatformClient


def test_application_addresses_and_commands_are_scoped_to_app_not_computer():
    calls = []

    def handle(request):
        calls.append((request.method, request.url, json.loads(request.content) if request.content else {}))
        return httpx.Response(200, json={"items": []})

    with ShadowPlatformClient("https://cloud.test", transport=httpx.MockTransport(handle)) as api:
        api.list_computer_applications(computer_id="workspace", state="failed", q="design", limit=12, offset=36)
        api.get_application_projects("workspace", q="my group")
        api.create_computer_application("workspace", name="Paper", request_id="a", entry="site/index.html", revision=9)
        api.get_computer_application("first")
        api.change_computer_application("first", generation=3, request_id="b", action="rollback", target=1)
        api.change_computer_application("second", generation=2, request_id="c", action="delete", confirm="second")
        api.get_application_logs("second")
        assert api.application_launch_path("first") == "/api/cloud/computers/apps/first/open"
        api.begin_application_visit("first")
        with pytest.raises(ValueError):
            api.begin_application_visit("..")
        with pytest.raises(ValueError):
            api.get_application_logs("..")

    base = "/api/cloud/computers/apps"
    assert [(method, url.path[len(base):]) for method, url, _ in calls] == [
        ("GET", ""), ("GET", "/projects/workspace"), ("POST", ""), ("GET", "/first"),
        ("POST", "/first"), ("POST", "/second"), ("GET", "/second/logs"), ("POST", "/first/open"),
    ]
    assert dict(calls[0][1].params) == {
        "computerId": "workspace", "q": "design", "state": "failed", "limit": "12", "offset": "36",
    }
    assert calls[1][1].params["q"] == "my group"
    assert calls[2][2] == {
        "computerId": "workspace", "name": "Paper", "revision": 9, "entry": "site/index.html",
        "include": [], "requestId": "a",
    }
    assert calls[4][2] == {"action": "rollback", "requestId": "b", "generation": 3, "target": 1}
    assert calls[5][2] == {"action": "delete", "requestId": "c", "generation": 2, "confirm": "second"}
