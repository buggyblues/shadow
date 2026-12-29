import json
from typing import get_type_hints

import httpx
import pytest

from shadowob_sdk import (
    ShadowClient,
    ShadowComputerControl,
    ShadowComputerControlPage,
    ShadowManagedComputer,
    ShadowNativeHostedBot,
    ShadowNativeHostedBotInput,
    ShadowNativeReauthorization,
    ShadowNativeHostingTarget,
    ShadowNativeHostingTargets,
    ShadowPlatformClient,
    ShadowStudioComputerAccess,
    ShadowStudioComputerBot,
)


ORIGIN = "https://hub.example.test"
PATH = "/api/v1/studio/projects/P_01/native/hosting-targets"
TARGET: ShadowNativeHostingTarget = {
    "computerId": "d2ddae09-a749-41e9-be8c-699772473b04",
    "label": "Workspace",
    "authorization": {"kind": "apiKey", "label": "Personal", "vendor": "deepseek", "billing": "account"},
    "revision": 5,
    "activeBots": 2,
    "computerAccess": True,
    "provider": "opencode",
    "profile": "a" * 64,
    "version": "2.6.7",
    "model": "test-model",
}
INPUT: ShadowNativeHostedBotInput = {
    "intent": "450e8400-e29b-41d4-a716-446655440004",
    "bot": {"name": "整理", "body": "cloud"},
    "computerId": TARGET["computerId"],
    "revision": TARGET["revision"],
    "profile": TARGET["profile"],
}


def test_reauthorization_accepts_a_reviewed_profile_only():
    grant: ShadowNativeReauthorization = {
        "intent": INPUT["intent"], "generation": 4, "computerId": TARGET["computerId"],
        "profile": TARGET["profile"], "botId": "agent-" + "a" * 32,
    }
    calls = []

    def handle(request):
        assert "authorization" not in request.headers
        assert request.url.path == PATH
        calls.append((request.method, json.loads(request.content)))
        return httpx.Response(200, json={"botId": grant["botId"]})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        result = client.reauthorize_native_bot("P_01", grant)
        assert result["botId"] == grant["botId"]
        for patch in ({"generation": True}, {"intent": "1"}, {"botId": "../x"}, {"profile": "old"},
                      {"action": "start"}, {"apiKey": "x"}):
            with pytest.raises(ValueError):
                client.reauthorize_native_bot("P_01", {**grant, **patch})
    assert calls == [("PUT", grant)]


def test_private_home_is_owner_control_without_an_export_route():
    calls = []
    machine = TARGET["computerId"]

    def handle(request):
        assert "authorization" not in request.headers
        assert request.url.path == "/api/cloud/computers/" + machine + "/private-home"
        calls.append((request.method, json.loads(request.content) if request.content else None))
        return httpx.Response(200, json={"generation": 5, "enabled": False})

    change = {"generation": 5, "action": "forget"}
    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        client.get_private_home(machine)
        client.change_private_home(machine, change)
        with pytest.raises(ValueError):
            client.get_private_home("../bad")
        for patch in ({"action": "export"}, {"generation": True}, {"data": 1}):
            with pytest.raises(ValueError):
                client.change_private_home(machine, {**change, **patch})
    assert calls == [("GET", None), ("PUT", change)]


def test_computer_bot_operations_remain_general_client_only():
    for method in (
        "enable_project_agent", "send_project_turn", "list_project_turns",
        "cancel_project_turn", "control_computer_agent",
    ):
        assert callable(getattr(ShadowClient, method))
        assert not hasattr(ShadowPlatformClient, method)


def test_native_hosting_targets_use_studio_project_and_first_party_session():
    calls = []

    def handle(request):
        assert request.headers["origin"] == ORIGIN
        assert "authorization" not in request.headers
        body = json.loads(request.content) if request.content else None
        calls.append((request.method, request.url.raw_path.decode(), body))
        if request.method == "GET":
            return httpx.Response(200, json={"targets": [TARGET]})
        return httpx.Response(200, json={"botId": "agent-cbe655d865824333820c26326823c056"})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        assert get_type_hints(client.list_native_hosting_targets)["return"] is ShadowNativeHostingTargets
        assert get_type_hints(client.create_native_hosted_bot)["return"] is ShadowNativeHostedBot
        assert client.list_native_hosting_targets("P_01") == {"targets": [TARGET]}
        selected = {
            **INPUT, "model": TARGET["model"], "activeBots": TARGET["activeBots"],
            "bot": {**INPUT["bot"], "token": "private"},
        }
        assert client.create_native_hosted_bot("P_01", selected) == {"botId": "agent-cbe655d865824333820c26326823c056"}
        client.create_native_hosted_bot("P_01", selected)
    assert calls == [("GET", PATH, None), ("POST", PATH, INPUT), ("POST", PATH, INPUT)]


@pytest.mark.parametrize("access", ["isolated", "workspace", "desktop"])
def test_native_hosting_forwards_only_explicit_grants_on_retry(access):
    calls = []

    def handle(request):
        assert request.method == "POST"
        assert request.url.path == PATH
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={"botId": "agent-cbe655d865824333820c26326823c056"})

    assert ShadowNativeHostedBotInput.__optional_keys__ == {"computerAccess"}
    assert get_type_hints(ShadowNativeHostedBotInput)["computerAccess"] == ShadowStudioComputerAccess
    assert get_type_hints(ShadowNativeHostingTarget)["computerAccess"] is bool
    payload = {**INPUT, "computerAccess": access}
    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        client.create_native_hosted_bot("P_01", payload)
        client.create_native_hosted_bot("P_01", payload)
    assert calls == [payload, payload]


def test_computer_pages_include_independent_studio_bot_grants_and_legacy_hosting():
    bots: list[ShadowStudioComputerBot] = [
        {
            "projectId": "P_01", "botId": "agent-cbe655d865824333820c26326823c056",
            "computerAccess": "workspace", "ready": True,
        },
        {
            "projectId": "P_02", "botId": "agent-427cded4dc1241a2b36d2add9ee7f9d3",
            "computerAccess": "desktop", "ready": False,
        },
    ]
    first = {"id": "first", "hosting": {"id": "legacy"}, "studioBots": []}
    second = {"id": TARGET["computerId"], "hosting": None, "studioBots": bots}

    def handle(request):
        assert request.url.path == "/api/cloud/computers"
        if request.url.params.get("cursor") == "page-2":
            return httpx.Response(200, json={"computers": [second], "next": None})
        return httpx.Response(200, json={"computers": [first], "next": "page-2"})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        assert get_type_hints(client.get_computer_control)["return"] is ShadowComputerControl
        assert get_type_hints(client.get_computer_control_page)["return"] is ShadowComputerControlPage
        assert get_type_hints(ShadowManagedComputer)["studioBots"] == list[ShadowStudioComputerBot]
        page = client.get_computer_control_page(cursor="page-2")
        assert page["computers"][0]["studioBots"] == bots
        assert client.get_computer_control() == {"computers": [first, second]}


def test_native_hosting_rejects_invalid_requests_and_handles_no_targets():
    calls = []

    def handle(request):
        calls.append(request.method)
        return httpx.Response(200, json={"targets": []})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(ValueError):
            client.list_native_hosting_targets("a/b")
        with pytest.raises(ValueError):
            client.create_native_hosted_bot("%2E%2E", INPUT)
        for change in (
            {"intent": "x"}, {"computerId": "x"}, {"revision": 0}, {"revision": 1.5},
            {"revision": True}, {"revision": 2**31},
            {"computerAccess": TARGET["computerAccess"]}, {"computerAccess": False},
            {"computerAccess": None}, {"computerAccess": "all"},
            {"bot": {"name": " ", "body": "cloud"}}, {"bot": {"name": "x"}},
        ):
            with pytest.raises(ValueError):
                client.create_native_hosted_bot("P_01", {**INPUT, **change})
        assert not calls
        assert client.list_native_hosting_targets("P_01") == {"targets": []}
        assert calls == ["GET"]


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409])
def test_native_hosting_preserves_http_errors(status):
    def handle(request):
        return httpx.Response(status, json={"code": "unavailable"})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(httpx.HTTPStatusError) as error:
            client.create_native_hosted_bot("P_01", INPUT)
        assert error.value.response.status_code == status
        assert error.value.response.json()["code"] == "unavailable"


def test_native_state_and_release_actions_bind_to_the_bot_and_generation():
    placement = ("P_01", TARGET["computerId"], "agent-" + "a" * 32)
    path = f"/api/cloud/computers/{placement[1]}/studio-bots/P_01/{placement[2]}"
    actual = []
    action = {"intent": INPUT["intent"], "generation": 3}
    actions = [
        {**action, "action": "drain"},
        {**action, "action": "publish", "releaseId": "opencode-2"},
        {**action, "action": "rollback", "revision": 1},
        {**action, "action": "start"},
    ]

    def handler(request):
        assert request.headers["origin"] == ORIGIN
        assert "authorization" not in request.headers
        actual.append((request.method, request.url.path, json.loads(request.content) if request.content else None))
        return httpx.Response(200, json={})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handler)) as client:
        client.get_native_hosted_bot(*placement)
        for item in actions:
            client.change_native_hosted_bot(*placement, item)
        for index in range(3):
            parts = list(placement)
            parts[index] = "../"
            with pytest.raises(ValueError):
                client.get_native_hosted_bot(*parts)
        for item in [
            {**actions[0], "generation": True}, {**actions[0], "generation": 0},
            {**actions[0], "image": "unsafe"}, {**actions[1], "releaseId": "image/path"},
            {**actions[2], "revision": 0}, {**actions[3], "intent": "invalid"},
        ]:
            with pytest.raises(ValueError):
                client.change_native_hosted_bot(*placement, item)
    assert actual == [("GET", path, None), *(("POST", path, item) for item in actions)]


def test_drive_deletion_confirmation_is_explicit_for_either_client(monkeypatch):
    requests = []
    ordinary = {"action": "destroy", "generation": 3}
    confirmed = {**ordinary, "deleteDrive": True}

    def record(method, url, **kwargs):
        assert method == "POST" and url == "/api/cloud/computers/pc/actions"
        requests.append(kwargs["json"])
        return {}

    with ShadowClient(ORIGIN, "token") as client:
        monkeypatch.setattr(client, "_request", record)
        client.control_managed_computer("pc", 3, "destroy")
        client.control_managed_computer("pc", 3, "destroy", delete_drive=True)
        with pytest.raises(ValueError):
            client.control_managed_computer("pc", 3, "sleep", delete_drive=True)
        with pytest.raises(ValueError):
            client.control_managed_computer("pc", 3, "destroy", delete_drive=1)

    def handle(request):
        assert request.url.path == "/api/cloud/computers/pc/actions"
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as platform:
        platform.control_managed_computer("pc", confirmed)
    assert requests == [ordinary, confirmed, confirmed]
