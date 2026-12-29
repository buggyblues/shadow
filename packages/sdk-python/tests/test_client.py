"""Basic unit tests for the Shadow Python SDK client initialization."""

import re
from pathlib import Path

from shadowob_sdk import (
    ShadowBotUsageSnapshotInput,
    ShadowClient,
    ShadowCommerceProductContext,
    ShadowCommunityAssetDefinition,
    ShadowCreatePollInput,
    ShadowEntitlement,
    ShadowPaidFileOpenResult,
    ShadowMessagePollSummary,
    ShadowPollOptionSummary,
    ShadowPollVoteInput,
    ShadowServerDesktopChatInputWidget,
    ShadowServerDesktopLayout,
    ShadowServerDesktopLayoutBuiltinAppItem,
    ShadowServerDesktopPhotoWidget,
    ShadowServerDesktopRemoteWidget,
    ShadowServerDesktopStickyNoteWidget,
    ShadowServerDesktopTypewriterWidget,
    ShadowServerDesktopVideoWidget,
    ShadowServerDesktopWebEmbedWidget,
    ShadowSocket,
    ShadowSettlementLine,
    ShadowUsageProviderSnapshot,
)


def _snake_case(name: str) -> str:
    for acronym in ("OAuth", "API", "URL", "ID"):
        name = name.replace(acronym, acronym.title())
    return re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", name).lower()


def test_python_client_method_names_match_typescript_sdk():
    package_root = Path(__file__).resolve().parents[2]
    ts_client = "\n".join(
        (package_root / "sdk/src" / filename).read_text()
        for filename in ("client.ts", "cloud-operations.ts", *sorted((package_root / "sdk/src/rest").glob("*.ts")))
    )

    ts_methods = {
        _snake_case(match.group(1))
        for match in re.finditer(r"^\s{2}async\s+([A-Za-z_][A-Za-z0-9_]*)\(", ts_client, re.M)
        if match.group(1) not in {"request", "requestRaw"}
    }
    # Cloud methods may return a typed promise directly, including generic repository commands.
    cloud = (package_root / "sdk/src/cloud-operations.ts").read_text()
    ts_methods.update(
        _snake_case(match.group(1))
        for match in re.finditer(r"^  ([A-Za-z_][A-Za-z0-9_]*)(?:<[^(\n]+>)?\(", cloud, re.M)
        if match.group(1) != "constructor"
    )
    py_methods = {
        name for name in dir(ShadowClient)
        if not name.startswith("_") and name != "close" and callable(getattr(ShadowClient, name))
    }

    assert py_methods == ts_methods


def test_client_creation():
    client = ShadowClient("https://example.com", "test-token")
    assert client._base_url == "https://example.com"
    assert client._token == "test-token"
    client.close()


def test_commerce_models_are_exported():
    assert ShadowCommerceProductContext
    assert ShadowCommunityAssetDefinition
    assert ShadowEntitlement
    assert ShadowPaidFileOpenResult
    assert ShadowSettlementLine


def test_poll_models_are_exported():
    assert ShadowCreatePollInput
    assert ShadowMessagePollSummary
    assert ShadowPollOptionSummary
    assert ShadowPollVoteInput


def test_client_strips_trailing_api():
    client = ShadowClient("https://example.com/api", "test-token")
    assert client._base_url == "https://example.com"
    client.close()


def test_client_strips_trailing_api_slash():
    client = ShadowClient("https://example.com/api/", "test-token")
    assert client._base_url == "https://example.com"
    client.close()


def test_client_context_manager():
    with ShadowClient("https://example.com", "test-token") as client:
        assert client._base_url == "https://example.com"


def test_list_servers_keeps_the_server_and_membership_pair(monkeypatch):
    server = {"id": "s", "name": "Space"}
    member = {"id": "m", "role": "owner", "serverId": "s"}
    with ShadowClient("https://example.com", "test-token") as client:
        def get(path):
            assert path == "/api/servers"
            return [{"server": server, "member": member}]

        monkeypatch.setattr(client, "_get", get)
        assert client.list_servers() == [{"server": server, "member": member}]


def test_oauth_authorization_helpers_use_camel_case_body(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_get(path, params=None):
        captured.append(("GET", path, params))
        return {"appName": "Demo"}

    def fake_post(path, json=None):
        captured.append(("POST", path, json))
        return {"redirectUrl": "https://app.test/callback?code=abc"}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)

    client.get_oauth_authorization(
        client_id="shadow_client",
        redirect_uri="https://app.test/callback",
        scope="user:read",
        state="state-1",
    )
    client.approve_oauth_authorization(
        client_id="shadow_client",
        redirect_uri="https://app.test/callback",
        scope="user:read",
        state="state-1",
    )
    client.approve_oauth_authorization_silently(
        client_id="shadow_client",
        redirect_uri="https://app.test/callback",
        scope="user:read",
        state="state-1",
    )

    assert captured == [
        (
            "GET",
            "/api/oauth/authorize",
            {
                "response_type": "code",
                "client_id": "shadow_client",
                "redirect_uri": "https://app.test/callback",
                "scope": "user:read",
                "state": "state-1",
            },
        ),
        (
            "POST",
            "/api/oauth/authorize",
            {
                "clientId": "shadow_client",
                "redirectUri": "https://app.test/callback",
                "scope": "user:read",
                "state": "state-1",
            },
        ),
        (
            "POST",
            "/api/oauth/authorize/silent",
            {
                "clientId": "shadow_client",
                "redirectUri": "https://app.test/callback",
                "scope": "user:read",
                "state": "state-1",
            },
        ),
    ]
    client.close()


def test_launch_scoped_data_plane_methods(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    class Response:
        def __init__(self, payload):
            self.payload = payload

        def raise_for_status(self):
            return None

        def json(self):
            return self.payload

    def fake_get(path, headers=None):
        calls.append(("get", path, headers))
        return Response({"channels": []})

    def fake_post(path, headers=None, json=None):
        calls.append(("post", path, headers, json))
        return Response({"channelId": "channel-1"})

    monkeypatch.setattr(client._http, "get", fake_get)
    monkeypatch.setattr(client._http, "post", fake_post)

    client.list_space_app_launch_channels("space-1", "travel", "launch-token")
    client.get_space_app_launch_message(
        "space-1", "travel", "launch-token", "message-1"
    )
    client.ensure_space_app_launch_channel(
        "space-1",
        "travel",
        "launch-token",
        dedupe_key="trip:1",
        name="Trip",
    )
    client.create_space_app_launch_poll(
        "space-1",
        "travel",
        "launch-token",
        channel_id="channel-1",
        question="Where next?",
        answers=["Paris", {"text": "Kyoto"}],
    )

    assert calls[0] == (
        "get",
        "/api/servers/space-1/space-apps/travel/launch/channels",
        {"Authorization": "Bearer launch-token"},
    )
    assert calls[1][1].endswith("/launch/messages/message-1")
    assert calls[2][3]["dedupeKey"] == "trip:1"
    assert calls[3][3]["answers"] == [{"text": "Paris"}, {"text": "Kyoto"}]
    client.close()


def test_poll_helpers_use_camel_case_body(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_get(path, params=None):
        calls.append(("get", path, params))
        return {"id": "poll-1"}

    def fake_post(path, json=None):
        calls.append(("post", path, json))
        return {"id": "poll-1"}

    def fake_delete(path):
        calls.append(("delete", path))
        return {"id": "poll-1"}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)
    monkeypatch.setattr(client, "_delete", fake_delete)

    client.create_poll(
        "channel-1",
        question="Which time works best?",
        answers=["10:00", {"text": "14:00", "emoji": ":clock2:"}],
        allow_multiselect=True,
        duration_hours=4,
    )
    client.get_poll("message-1")
    client.vote_poll("message-1", answer_ids=[1, 2])
    client.remove_poll_vote("message-1")
    client.end_poll("message-1")
    client.get_poll_voters("message-1", "option-1", limit=25, cursor="2026-07-08T12:00:00Z")

    assert calls == [
        (
            "post",
            "/api/channels/channel-1/polls",
            {
                "question": "Which time works best?",
                "answers": [{"text": "10:00"}, {"text": "14:00", "emoji": ":clock2:"}],
                "allowMultiselect": True,
                "durationHours": 4,
                "layoutType": 1,
            },
        ),
        ("get", "/api/messages/message-1/poll", None),
        ("post", "/api/messages/message-1/poll/votes", {"answerIds": [1, 2]}),
        ("delete", "/api/messages/message-1/poll/votes"),
        ("post", "/api/messages/message-1/poll/end", None),
        (
            "get",
            "/api/messages/message-1/poll/options/option-1/voters",
            {"limit": 25, "cursor": "2026-07-08T12:00:00Z"},
        ),
    ]
    client.close()


def test_get_commerce_offer_checkout_preview(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, *, params=None):
        captured["path"] = path
        captured["params"] = params
        return {"viewerState": "active", "nextAction": "open_paid_file"}

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_commerce_offer_checkout_preview(
        "offer-1", sku_id="sku-1", viewer_user_id="user-2"
    )

    assert captured == {
        "path": "/api/commerce/offers/offer-1/checkout-preview",
        "params": {"skuId": "sku-1", "viewerUserId": "user-2"},
    }
    assert result["nextAction"] == "open_paid_file"
    client.close()


def test_get_oauth_commerce_entitlement_access(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, *, params=None):
        captured["path"] = path
        captured["params"] = params
        return {"allowed": True, "resourceId": "app-1:premium"}

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_oauth_commerce_entitlement_access(
        resource_type="external_app", resource_id="app-1:premium", capability="use"
    )

    assert captured == {
        "path": "/api/oauth/commerce/entitlements",
        "params": {
            "resourceType": "external_app",
            "resourceId": "app-1:premium",
            "capability": "use",
        },
    }
    assert result["allowed"] is True
    client.close()


def test_redeem_oauth_commerce_entitlement(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"redeemed": True, "resourceId": "app-1:premium"}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.redeem_oauth_commerce_entitlement(
        idempotency_key="redeem-key-1",
        resource_id="app-1:premium",
        metadata={"providerOrderId": "provider-order-1"},
    )

    assert captured == {
        "path": "/api/oauth/commerce/entitlements/redeem",
        "json": {
            "idempotencyKey": "redeem-key-1",
            "resourceId": "app-1:premium",
            "metadata": {"providerOrderId": "provider-order-1"},
        },
    }
    assert result["redeemed"] is True
    client.close()


def test_bot_catalog_and_order_resource_ids(monkeypatch):
    client = ShadowClient("https://example.com", "token")
    calls = []

    def capture(method):
        def record(path, *, params=None, json=None):
            calls.append((method, path, params or json))
            return {"ok": True}
        return record

    for method in ("get", "post", "put", "patch"):
        monkeypatch.setattr(client, "_" + method, capture(method))
    client.update_bot("b", enabled=False, avatar_url=None)
    client.update_bot("b", description="", allowed_server_ids=[])
    client.get_bot_chat_access("b")
    client.list_products("s", status="draft", category_id="cat", offset=0)
    client.get_product("p")
    client.list_orders(shop_id="s", status="paid", offset=0)
    client.list_shop_orders("s", limit=2)
    client.get_order("o")
    client.cancel_order("o")
    client.complete_order("o")
    client.update_order_status("s", "o", status="shipped", tracking_no="1")
    client.create_review("o", product_id="p", rating=5, is_anonymous=False)
    client.list_product_reviews("p")
    client.list_order_reviews("o")
    client.reply_to_review("s", "r", "thanks")
    assert calls == [
        ("patch", "/api/bots/b", {"avatarUrl": None, "enabled": False}),
        ("patch", "/api/bots/b", {"description": "", "allowedServerIds": []}),
        ("get", "/api/bots/b/chat-access", None),
        ("get", "/api/shops/s/products", {"status": "draft", "categoryId": "cat", "offset": 0}),
        ("get", "/api/products/p", None),
        ("get", "/api/orders", {"shopId": "s", "status": "paid", "offset": 0}),
        ("get", "/api/shops/s/orders", {"limit": 2}),
        ("get", "/api/orders/o", None),
        ("post", "/api/orders/o/cancel", None),
        ("post", "/api/orders/o/complete", None),
        ("put", "/api/shops/s/orders/o/status", {"status": "shipped", "trackingNo": "1"}),
        ("post", "/api/orders/o/reviews", {"productId": "p", "rating": 5, "isAnonymous": False}),
        ("get", "/api/products/p/reviews", None),
        ("get", "/api/orders/o/reviews", None),
        ("put", "/api/shops/s/reviews/r/reply", {"reply": "thanks"}),
    ]
    client.close()


def test_get_wallet_transactions_with_display_filters(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, *, params=None):
        captured["path"] = path
        captured["params"] = params
        return {"items": [], "total": 2, "nextOffset": None}

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_wallet_transactions(
        audience="consumer", direction="income", limit=20, offset=40
    )

    assert captured == {
        "path": "/api/wallet/transactions",
        "params": {
            "audience": "consumer",
            "direction": "income",
            "limit": 20,
            "offset": 40,
        },
    }
    assert result == {"items": [], "total": 2, "nextOffset": None}
    client.close()


def test_resolve_attachment_media_url_accepts_variant(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, *, params=None):
        captured["path"] = path
        captured["params"] = params
        return {
            "url": "/api/media/signed/token",
            "expiresAt": "2026-05-13T04:00:00.000Z",
        }

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.resolve_attachment_media_url(
        "attachment-1", disposition="inline", variant="preview"
    )

    assert captured == {
        "path": "/api/attachments/attachment-1/media-url",
        "params": {"disposition": "inline", "variant": "preview"},
    }
    assert result["url"] == "/api/media/signed/token"
    client.close()


def test_upload_media_supports_voice_metadata(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_multipart(method, path, *, files, data=None):
        captured["method"] = method
        captured["path"] = path
        captured["files"] = files
        captured["data"] = data
        return {"url": "/shadow/uploads/voice.wav"}

    monkeypatch.setattr(client, "_multipart_request", fake_multipart)

    result = client.upload_media(
        b"voice",
        "voice.wav",
        "audio/wav",
        "message-1",
        kind="voice",
        duration_ms=1200,
        waveform_peaks=[0.1, 0.2],
        transcript_text="hello",
        transcript_language="en",
        transcript_source="runtime",
    )

    assert captured["method"] == "POST"
    assert captured["path"] == "/api/media/upload"
    assert captured["files"]["file"] == ("voice.wav", b"voice", "audio/wav")
    assert captured["data"] == {
        "messageId": "message-1",
        "kind": "voice",
        "durationMs": "1200",
        "waveformPeaks": "[0.1, 0.2]",
        "transcriptText": "hello",
        "transcriptLanguage": "en",
        "transcriptSource": "runtime",
    }
    assert result["url"] == "/shadow/uploads/voice.wav"
    client.close()


def test_call_space_app_command_multipart_wraps_input(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_multipart(method, path, *, files, data=None):
        captured["method"] = method
        captured["path"] = path
        captured["files"] = files
        captured["data"] = data
        return {"ok": True}

    monkeypatch.setattr(client, "_multipart_request", fake_multipart)

    result = client.call_space_app_command_multipart(
        "server-1",
        "demo-desk",
        "files.import",
        input={"purpose": "import"},
        file=b"pdf",
        filename="input.pdf",
        content_type="application/pdf",
        channel_id="channel-1",
    )

    assert captured == {
        "method": "POST",
        "path": "/api/servers/server-1/space-apps/demo-desk/commands/files.import",
        "files": {"file": ("input.pdf", b"pdf", "application/pdf")},
        "data": {
            "input": '{"purpose": "import"}',
            "channelId": "channel-1",
        },
    }
    assert result["ok"] is True
    client.close()


def test_get_channel_bootstrap_uses_message_limit(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, *, params=None):
        captured["path"] = path
        captured["params"] = params
        return {
            "access": {"canAccess": True},
            "channel": {"id": "channel-1"},
            "server": None,
            "channels": [],
            "members": [],
            "messages": {"messages": [], "hasMore": False},
            "slashCommands": {"commands": []},
        }

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_channel_bootstrap("channel-1", messages_limit=50)

    assert captured == {
        "path": "/api/channels/channel-1/bootstrap",
        "params": {"messagesLimit": 50},
    }
    assert result["messages"]["hasMore"] is False
    client.close()


def test_join_voice_channel_posts_state(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"credentials": {"appId": "agora-app", "uid": 1}, "state": {"participants": []}}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.join_voice_channel("channel-1", client_id="cli", muted=True)

    assert captured == {
        "path": "/api/channels/channel-1/voice/join",
        "json": {"clientId": "cli", "muted": True},
    }
    assert result["credentials"]["appId"] == "agora-app"
    client.close()


def test_renew_and_leave_voice_channel_posts_client_id(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_post(path, json=None):
        calls.append({"path": path, "json": json})
        return {"credentials": {"appId": "agora-app"}, "state": {"participants": []}}

    monkeypatch.setattr(client, "_post", fake_post)

    client.renew_voice_credentials("channel-1", client_id="cli")
    client.leave_voice_channel("channel-1", client_id="cli")

    assert calls == [
        {
            "path": "/api/channels/channel-1/voice/renew",
            "json": {"clientId": "cli"},
        },
        {
            "path": "/api/channels/channel-1/voice/leave",
            "json": {"clientId": "cli"},
        },
    ]
    client.close()


def test_voice_message_attachment_helpers(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_put(path, json=None):
        calls.append(("PUT", path, json))
        return {"ok": True}

    def fake_post(path, json=None):
        calls.append(("POST", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_put", fake_put)
    monkeypatch.setattr(client, "_post", fake_post)

    client.mark_voice_played("attachment-1", position_ms=500, completed=True)
    client.request_voice_transcript("attachment-1", language="en")
    client.update_voice_transcript("attachment-1", text="hello", language="en", source="runtime")

    assert calls == [
        (
            "PUT",
            "/api/attachments/attachment-1/voice-playback",
            {"positionMs": 500, "completed": True},
        ),
        (
            "POST",
            "/api/attachments/attachment-1/transcript",
            {"mode": "server", "language": "en"},
        ),
        (
            "PUT",
            "/api/attachments/attachment-1/transcript",
            {"text": "hello", "language": "en", "source": "runtime"},
        ),
    ]
    client.close()


def test_socket_creation():
    sock = ShadowSocket("https://example.com", "test-token")
    assert sock.connected is False
    assert sock._server_url == "https://example.com"


def test_bot_policy_resource(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []
    for method in ("_get", "_patch", "_delete"):
        monkeypatch.setattr(client, method, lambda path, m=method, **kw: calls.append((m, path, kw)))
    body = {"policies": [{"serverId": "space", "channelId": "room", "reply": False, "voice": {"autoJoin": True}}]}
    client.list_bot_policies("bot", server_id="space")
    client.get_effective_bot_policy("bot", "room")
    client.update_bot_policies("bot", body)
    client.delete_bot_policy("bot", "policy")
    base = "/api/bots/bot/policies"
    assert calls == [
        ("_get", base, {"params": {"serverId": "space"}}),
        ("_get", base + "/effective/room", {}),
        ("_patch", base, {"json": body}),
        ("_delete", base + "/policy", {}),
    ]
    client.close()


def test_slash_command_registry_methods(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_put(path, json=None):
        captured["put"] = {"path": path, "json": json}
        return {"ok": True, "commands": json["commands"]}

    def fake_get(path, *, params=None):
        captured.setdefault("get", []).append(path)
        return {"commands": [{"name": "audit"}]}

    monkeypatch.setattr(client, "_put", fake_put)
    monkeypatch.setattr(client, "_get", fake_get)

    result = client.update_bot_slash_commands(
        "agent-1", [{"name": "audit", "description": "Run audit"}]
    )
    agent_commands = client.get_bot_slash_commands("agent-1")
    channel_commands = client.list_channel_slash_commands("channel-1")

    assert captured["put"] == {
        "path": "/api/bots/agent-1/slash-commands",
        "json": {"commands": [{"name": "audit", "description": "Run audit"}]},
    }
    assert captured["get"] == [
        "/api/bots/agent-1/slash-commands",
        "/api/channels/channel-1/slash-commands",
    ]
    assert result["ok"] is True
    assert agent_commands["commands"][0]["name"] == "audit"
    assert channel_commands["commands"][0]["name"] == "audit"
    client.close()


def test_report_bot_usage_snapshot_posts_runtime_telemetry(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"ok": True}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.report_bot_usage_snapshot(
        "agent-1",
        {
            "source": "agent-usage",
            "model": "deepseek-v4-flash",
            "totalTokens": 1234,
        },
    )

    assert captured == {
        "path": "/api/bots/agent-1/usage-snapshot",
        "json": {
            "source": "agent-usage",
            "model": "deepseek-v4-flash",
            "totalTokens": 1234,
        },
    }
    assert result == {"ok": True}
    client.close()


def test_report_bot_usage_snapshot_accepts_typed_payload(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"ok": True}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.report_bot_usage_snapshot(
        "agent-1",
        ShadowBotUsageSnapshotInput(
            source="agent-usage",
            model="deepseek-v4-flash",
            total_usd=0.12,
            input_tokens=100,
            total_tokens=1234,
            providers=[
                ShadowUsageProviderSnapshot(
                    provider="test-provider",
                    amount_usd=0.12,
                    total_tokens=1234,
                )
            ],
        ),
    )

    assert captured == {
        "path": "/api/bots/agent-1/usage-snapshot",
        "json": {
            "source": "agent-usage",
            "model": "deepseek-v4-flash",
            "totalUsd": 0.12,
            "inputTokens": 100,
            "totalTokens": 1234,
            "providers": [
                {
                    "provider": "test-provider",
                    "amountUsd": 0.12,
                    "totalTokens": 1234,
                }
            ],
        },
    }
    assert result == {"ok": True}
    client.close()


def test_send_message_includes_mentions(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"id": "msg-1"}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.send_message(
        "channel-1",
        "hello @alice",
        mentions=[
            {
                "kind": "user",
                "targetId": "user-1",
                "userId": "user-1",
                "token": "<@user-1>",
                "sourceToken": "@alice",
                "label": "@Alice",
            }
        ],
    )

    assert captured == {
        "path": "/api/channels/channel-1/messages",
        "json": {
            "content": "hello @alice",
            "mentions": [
                {
                    "kind": "user",
                    "targetId": "user-1",
                    "userId": "user-1",
                    "token": "<@user-1>",
                    "sourceToken": "@alice",
                    "label": "@Alice",
                }
            ],
        },
    }
    assert result == {"id": "msg-1"}
    client.close()


def test_suggest_and_resolve_mentions(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_get(path, params=None):
        captured.append(("get", path, params))
        return {"suggestions": []}

    def fake_post(path, json=None):
        captured.append(("post", path, json))
        return {"mentions": []}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)

    assert client.suggest_mentions("channel-1", "#", query="general", limit=10) == {
        "suggestions": []
    }
    assert client.resolve_mentions("channel-1", "hello #general") == {"mentions": []}

    assert captured == [
        (
            "get",
            "/api/mentions/suggest",
            {"channelId": "channel-1", "trigger": "#", "q": "general", "limit": 10},
        ),
        ("post", "/api/mentions/resolve", {"channelId": "channel-1", "content": "hello #general"}),
    ]
    client.close()


def test_get_messages_around(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, params=None):
        captured["path"] = path
        captured["params"] = params
        return {"messages": [], "hasMore": False}

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_messages_around("channel-1", "message-1", limit=25)

    assert captured == {
        "path": "/api/channels/channel-1/messages/around/message-1",
        "params": {"limit": 25},
    }
    assert result == {"messages": [], "hasMore": False}
    client.close()


def test_send_thread_message_includes_mentions(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"id": "msg-1"}

    monkeypatch.setattr(client, "_post", fake_post)

    client.send_to_thread(
        "thread-1",
        "hello @alice",
        mentions=[
            {
                "kind": "user",
                "targetId": "user-1",
                "userId": "user-1",
                "token": "<@user-1>",
                "sourceToken": "@alice",
                "label": "@Alice",
            }
        ],
    )

    assert captured["path"] == "/api/threads/thread-1/messages"
    assert captured["json"]["mentions"][0]["sourceToken"] == "@alice"
    client.close()


def test_submit_interactive_action_posts_to_source_message(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"id": "reply-1"}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.submit_interactive_action(
        "message-1",
        block_id="office-hour",
        action_id="submit",
        values={"pain": "Manual reporting"},
    )

    assert captured == {
        "path": "/api/messages/message-1/interactive",
        "json": {
            "blockId": "office-hour",
            "actionId": "submit",
            "values": {"pain": "Manual reporting"},
        },
    }
    assert result == {"id": "reply-1"}
    client.close()


def test_get_interactive_state_fetches_source_state(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_get(path, params=None):
        captured["path"] = path
        captured["params"] = params
        return {"sourceMessageId": "message-1", "blockId": "office-hour", "submitted": True}

    monkeypatch.setattr(client, "_get", fake_get)

    result = client.get_interactive_state("message-1", block_id="office-hour")

    assert captured == {
        "path": "/api/messages/message-1/interactive-state",
        "params": {"blockId": "office-hour"},
    }
    assert result["submitted"] is True
    client.close()


def test_send_to_thread_posts_metadata(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"id": "thread-message-1"}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.send_to_thread(
        "thread-1",
        "Thread reply",
        metadata={
            "collaboration": {
                "id": "collab-1",
                "rootMessageId": "root-1",
                "botId": "bot-1",
                "turn": 1,
            }
        },
    )

    assert captured == {
        "path": "/api/threads/thread-1/messages",
        "json": {
            "content": "Thread reply",
            "metadata": {
                "collaboration": {
                    "id": "collab-1",
                    "rootMessageId": "root-1",
                    "botId": "bot-1",
                    "turn": 1,
                }
            },
        },
    }
    assert result == {"id": "thread-message-1"}
    client.close()


def test_send_to_thread_posts_reply_to_id(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = {}

    def fake_post(path, json=None):
        captured["path"] = path
        captured["json"] = json
        return {"id": "thread-message-1"}

    monkeypatch.setattr(client, "_post", fake_post)

    result = client.send_to_thread("thread-1", "Thread reply", reply_to_id="message-1")

    assert captured == {
        "path": "/api/threads/thread-1/messages",
        "json": {"content": "Thread reply", "replyToId": "message-1"},
    }
    assert result == {"id": "thread-message-1"}
    client.close()


def test_channel_access_request_and_review(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_post(path, json=None):
        captured.append(("post", path, json))
        return {"ok": True, "status": "pending", "requestId": "req-1"}

    def fake_patch(path, json=None):
        captured.append(("patch", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_post", fake_post)
    monkeypatch.setattr(client, "_patch", fake_patch)

    assert client.request_channel_access("ch-1")["status"] == "pending"
    assert client.review_channel_join_request("req-1", "approved") == {"ok": True}
    assert captured == [
        ("post", "/api/channels/ch-1/join-requests", None),
        ("patch", "/api/channel-join-requests/req-1", {"status": "approved"}),
    ]
    client.close()


def test_server_access_fetch_request_and_review(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_get(path):
        captured.append(("get", path, None))
        return {"canAccess": False, "requiresApproval": True}

    def fake_post(path, json=None):
        captured.append(("post", path, json))
        return {"ok": True, "status": "pending", "requestId": "req-1"}

    def fake_patch(path, json=None):
        captured.append(("patch", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)
    monkeypatch.setattr(client, "_patch", fake_patch)

    assert client.get_server_access("private")["requiresApproval"] is True
    assert client.request_server_access("private")["status"] == "pending"
    assert client.review_server_join_request("req-1", "approved") == {"ok": True}
    assert captured == [
        ("get", "/api/servers/private/access", None),
        ("post", "/api/servers/private/join-requests", None),
        ("patch", "/api/servers/join-requests/req-1", {"status": "approved"}),
    ]
    client.close()


def test_server_desktop_layout_methods_use_shared_endpoint(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    layout = ShadowServerDesktopLayout(
        items=[
            ShadowServerDesktopLayoutBuiltinAppItem(
                id="builtin:workspace",
                kind="builtin-app",
                builtin_key="workspace",
                title="Workspace",
                x=24,
                y=56,
            )
        ],
        widgets=[
            ShadowServerDesktopStickyNoteWidget(
                id="widget:notice",
                kind="sticky-note",
                x=128,
                y=168,
                width_cells=6,
                height_cells=4,
                rotation=4,
                content="## Notice",
            ),
            ShadowServerDesktopChatInputWidget(
                id="widget:chat",
                kind="chat-input",
                x=456,
                y=168,
                width_cells=10,
                height_cells=4,
                rotation=-3,
                default_bot_id="550e8400-e29b-41d4-a716-446655440001",
                placeholder="Ask Bot anything",
                completion_items=["Summarize today", "Draft a reply"],
            ),
            ShadowServerDesktopVideoWidget(
                id="widget:youtube",
                kind="video-player",
                provider="youtube",
                x=456,
                y=168,
                width_cells=10,
                height_cells=6,
                rotation=7,
                source="https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                title="Launch video",
                autoplay=False,
                muted=True,
                danmaku=False,
                show_cover=True,
            ),
            ShadowServerDesktopTypewriterWidget(
                id="widget:typewriter",
                kind="typewriter",
                x=760,
                y=168,
                width_cells=8,
                height_cells=6,
                rotation=-8,
                content="SYSTEM READY",
                speed_ms=160,
                pause_ms=1800,
                loop=True,
                cursor=True,
                font_family="mono",
                font_size=32,
                color="#ffffff",
                text_shadow="soft",
                text_stroke_width=0,
                text_stroke_color="#000000",
            ),
            ShadowServerDesktopPhotoWidget(
                id="widget:photo",
                kind="photo",
                source_type="url",
                source="https://example.com/photo.jpg",
                x=24,
                y=392,
                width_cells=6,
                aspect_ratio=1.5,
                rotation=-6,
                title="Photo",
            ),
            ShadowServerDesktopWebEmbedWidget(
                id="widget:docs",
                kind="web-embed",
                source_type="url",
                source="https://example.com/docs",
                x=760,
                y=168,
                width_cells=10,
                height_cells=8,
                rotation=5,
                title="Docs",
            ),
            ShadowServerDesktopRemoteWidget(
                id="widget:currency",
                kind="remote-widget",
                source_id="travel:currency",
                x=24,
                y=672,
                width_cells=6,
                height_cells=4,
                options={"base": "USD", "quote": "CNY"},
            ),
        ],
    )

    def fake_get(path):
        captured.append(("get", path, None))
        return {"version": 2, "items": [], "widgets": []}

    def fake_patch(path, json=None):
        captured.append(("patch", path, json))
        return json

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_patch", fake_patch)

    assert client.get_server_desktop_layout("shadow-plays")["version"] == 2
    assert client.update_server_desktop_layout("shadow-plays", layout)["widgets"][0][
        "widthCells"
    ] == 6
    assert captured == [
        ("get", "/api/servers/shadow-plays/desktop-layout", None),
        (
            "patch",
            "/api/servers/shadow-plays/desktop-layout",
            {
                "version": 2,
                "items": [
                    {
                        "id": "builtin:workspace",
                        "kind": "builtin-app",
                        "builtinKey": "workspace",
                        "title": "Workspace",
                        "x": 24,
                        "y": 56,
                    }
                ],
                "widgets": [
                    {
                        "id": "widget:notice",
                        "kind": "sticky-note",
                        "x": 128,
                        "y": 168,
                        "widthCells": 6,
                        "heightCells": 4,
                        "rotation": 4,
                        "content": "## Notice",
                    },
                    {
                        "id": "widget:chat",
                        "kind": "chat-input",
                        "x": 456,
                        "y": 168,
                        "widthCells": 10,
                        "heightCells": 4,
                        "rotation": -3,
                        "defaultBotId": "550e8400-e29b-41d4-a716-446655440001",
                        "placeholder": "Ask Bot anything",
                        "completionItems": ["Summarize today", "Draft a reply"],
                    },
                    {
                        "id": "widget:youtube",
                        "kind": "video-player",
                        "provider": "youtube",
                        "x": 456,
                        "y": 168,
                        "widthCells": 10,
                        "heightCells": 6,
                        "rotation": 7,
                        "source": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
                        "title": "Launch video",
                        "autoplay": False,
                        "muted": True,
                        "danmaku": False,
                        "showCover": True,
                    },
                    {
                        "id": "widget:typewriter",
                        "kind": "typewriter",
                        "x": 760,
                        "y": 168,
                        "widthCells": 8,
                        "heightCells": 6,
                        "rotation": -8,
                        "content": "SYSTEM READY",
                        "speedMs": 160,
                        "pauseMs": 1800,
                        "loop": True,
                        "cursor": True,
                        "fontFamily": "mono",
                        "fontSize": 32,
                        "color": "#ffffff",
                        "textShadow": "soft",
                        "textStrokeWidth": 0,
                        "textStrokeColor": "#000000",
                    },
                    {
                        "id": "widget:photo",
                        "kind": "photo",
                        "sourceType": "url",
                        "source": "https://example.com/photo.jpg",
                        "x": 24,
                        "y": 392,
                        "widthCells": 6,
                        "aspectRatio": 1.5,
                        "rotation": -6,
                        "title": "Photo",
                    },
                    {
                        "id": "widget:docs",
                        "kind": "web-embed",
                        "sourceType": "url",
                        "source": "https://example.com/docs",
                        "x": 760,
                        "y": 168,
                        "widthCells": 10,
                        "heightCells": 8,
                        "rotation": 5,
                        "title": "Docs",
                    },
                    {
                        "id": "widget:currency",
                        "kind": "remote-widget",
                        "sourceId": "travel:currency",
                        "x": 24,
                        "y": 672,
                        "widthCells": 6,
                        "heightCells": 4,
                        "options": {"base": "USD", "quote": "CNY"},
                    },
                ],
            },
        ),
    ]
    client.close()


def test_server_widget_methods_use_generic_endpoints(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_get(path):
        captured.append(("get", path, None))
        return []

    def fake_post(path, json=None):
        captured.append(("post", path, json))
        return {"sourceId": "travel:currency", "data": {"rate": 7.2}}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)

    assert client.list_server_widgets("shadow-plays") == []
    assert client.get_server_widget_data(
        "shadow-plays", "travel:currency", options={"base": "USD", "quote": "CNY"}
    )["data"]["rate"] == 7.2
    assert captured == [
        ("get", "/api/servers/shadow-plays/widgets", None),
        (
            "post",
            "/api/servers/shadow-plays/widgets/travel%3Acurrency/data",
            {"options": {"base": "USD", "quote": "CNY"}},
        ),
    ]
    client.close()


def test_commerce_picker_purchase_and_entitlement_paths(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    captured = []

    def fake_get(path, *, params=None):
        captured.append(("get", path, params))
        return {"cards": []}

    def fake_post(path, json=None):
        captured.append(("post", path, json))
        return {"ok": True}

    def fake_patch(path, json=None):
        captured.append(("patch", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)
    monkeypatch.setattr(client, "_patch", fake_patch)

    assert client.list_commerce_product_cards(
        offset=0,
        channel_id="channel-1",
        limit=3,
    ) == {"cards": []}
    assert client.buy_product(
        "shop-1",
        "prod-1",
        expected_amount=120, idempotency_key="product-idem-1",
    ) == {"ok": True}
    assert client.create_shop_asset_definition(
        "shop-1",
        assetType="badge",
        name="Founder",
        status="active",
    ) == {"ok": True}
    assert client.update_shop_asset_definition(
        "shop-1",
        "asset-def-1",
        status="paused",
    ) == {"ok": True}
    assert client.create_commerce_deliverable(
        "shop-1",
        "offer-1",
        kind="community_asset",
        resourceType="community_asset_definition",
        resourceId="asset-def-1",
    ) == {"ok": True}
    assert client.lock_community_asset("grant-1", idempotency_key="lock-idem-1") == {"ok": True}
    assert client.unlock_community_asset("grant-1", idempotency_key="unlock-idem-1") == {"ok": True}
    assert client.revoke_community_asset(
        "grant-1", idempotency_key="revoke-idem-1", reason="cleanup"
    ) == {"ok": True}
    assert client.send_tip(
        recipient_user_id="user-2",
        amount=10,
        idempotency_key="tip-idem-1",
    ) == {"ok": True}
    assert client.send_gift(
        recipient_user_id="user-2",
        currencies=[{"currencyCode": "shrimp_coin", "amount": 5}],
        idempotency_key="gift-idem-1",
    ) == {"ok": True}
    assert client.list_settlements(limit=20, offset=40) == {"cards": []}
    assert client.purchase_message_commerce_card(
        "msg-1", "card-1", idempotency_key="retry-card", expected_amount=120
    ) == {"ok": True}
    assert client.purchase_commerce_offer(
        "offer-1", idempotency_key="retry-offer", expected_amount=120,
        auto_renew=True, destination_kind="channel", destination_id="dm-1",
    ) == {"ok": True}
    assert client.request_refund_review("ent-1", reason="Missing") == {"ok": True}
    assert client.refund_requests("ent-1", offset=0) == {"cards": []}
    assert client.place_order(
        "shop-1",
        expected_amount=240, idempotency_key="order-idem-1",
        items=[{"productId": "prod-1", "skuId": "sku-1", "quantity": 2}],
    ) == {"ok": True}
    assert client.complete_order("order-1") == {"ok": True}
    assert client.cancel_entitlement("ent-1", reason="user_cancelled") == {"ok": True}
    assert client.cancel_entitlement_renewal(
        "ent-1", reason="buyer_cancelled_auto_renewal"
    ) == {"ok": True}
    assert captured == [
        ("get", "/api/commerce/product-picker", {"offset": 0, "channelId": "channel-1", "limit": 3}),
        (
            "post",
            "/api/shops/shop-1/products/prod-1/purchase",
            {"expectedAmount": 120, "idempotencyKey": "product-idem-1"},
        ),
        (
            "post",
            "/api/shops/shop-1/assets",
            {"assetType": "badge", "name": "Founder", "status": "active"},
        ),
        (
            "patch",
            "/api/shops/shop-1/assets/asset-def-1",
            {"status": "paused"},
        ),
        (
            "post",
            "/api/shops/shop-1/offers/offer-1/deliverables",
            {
                "kind": "community_asset",
                "resourceType": "community_asset_definition",
                "resourceId": "asset-def-1",
            },
        ),
        (
            "post",
            "/api/economy/assets/grant-1/lock",
            {"idempotencyKey": "lock-idem-1"},
        ),
        (
            "post",
            "/api/economy/assets/grant-1/unlock",
            {"idempotencyKey": "unlock-idem-1"},
        ),
        (
            "post",
            "/api/economy/assets/grant-1/revoke",
            {"idempotencyKey": "revoke-idem-1", "reason": "cleanup"},
        ),
        (
            "post",
            "/api/economy/tips",
            {"recipientUserId": "user-2", "amount": 10, "idempotencyKey": "tip-idem-1"},
        ),
        (
            "post",
            "/api/economy/gifts",
            {
                "recipientUserId": "user-2",
                "idempotencyKey": "gift-idem-1",
                "currencies": [{"currencyCode": "shrimp_coin", "amount": 5}],
            },
        ),
        ("get", "/api/economy/settlements", {"limit": 20, "offset": 40}),
        ("post", "/api/messages/msg-1/commerce-cards/card-1/purchase",
         {"idempotencyKey": "retry-card", "expectedAmount": 120}),
        ("post", "/api/commerce/offers/offer-1/purchase",
         {"idempotencyKey": "retry-offer", "expectedAmount": 120,
          "autoRenew": True, "destinationKind": "channel", "destinationId": "dm-1"}),
        ("post", "/api/entitlements/ent-1/refund-requests", {"reason": "Missing"}),
        ("get", "/api/entitlements/ent-1/refund-requests", {"offset": 0}),
        (
            "post",
            "/api/shops/shop-1/orders",
            {
                "idempotencyKey": "order-idem-1", "expectedAmount": 240,
                "items": [{"productId": "prod-1", "skuId": "sku-1", "quantity": 2}],
            },
        ),
        ("post", "/api/orders/order-1/complete", None),
        ("post", "/api/entitlements/ent-1/cancel", {"reason": "user_cancelled"}),
        (
            "post",
            "/api/entitlements/ent-1/cancel-renewal",
            {"reason": "buyer_cancelled_auto_renewal"},
        ),
    ]
    client.close()


def test_workspace_extended_methods_use_documented_endpoints(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_get(path, *, params=None):
        calls.append(("GET", path, params))
        return []

    def fake_post(path, json=None):
        calls.append(("POST", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)

    client.batch_workspace_children("server-1", ["folder-1", None])
    client.search_workspace_folders("server-1", query="docs", limit=5)
    client.search_workspace_files("server-1", query="index", ext="md", limit=10, offset=20)
    client.clone_workspace_file("server-1", "file-1")
    client.paste_workspace_nodes(
        "server-1",
        source_workspace_id="workspace-1",
        node_ids=["node-1"],
        mode="copy",
        target_parent_id="folder-2",
    )
    client.execute_workspace_commands("server-1", [{"type": "rename", "nodeId": "node-1"}])

    assert calls == [
        (
            "POST",
            "/api/servers/server-1/workspace/children/batch",
            {"parentIds": ["folder-1", None]},
        ),
        (
            "GET",
            "/api/servers/server-1/workspace/folders/search",
            {"searchText": "docs", "limit": 5},
        ),
        (
            "GET",
            "/api/servers/server-1/workspace/files/search",
            {"searchText": "index", "ext": "md", "limit": 10, "offset": 20},
        ),
        ("POST", "/api/servers/server-1/workspace/files/file-1/clone", None),
        (
            "POST",
            "/api/servers/server-1/workspace/nodes/paste",
            {
                "sourceWorkspaceId": "workspace-1",
                "nodeIds": ["node-1"],
                "mode": "copy",
                "targetParentId": "folder-2",
            },
        ),
        (
            "POST",
            "/api/servers/server-1/workspace/commands",
            {"commands": [{"type": "rename", "nodeId": "node-1"}]},
        ),
    ]
    client.close()


def test_recharge_methods_use_current_api_paths(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_get(path, *, params=None):
        calls.append(("GET", path, params))
        return {"ok": True}

    def fake_post(path, json=None):
        calls.append(("POST", path, json))
        return {"ok": True}

    monkeypatch.setattr(client, "_get", fake_get)
    monkeypatch.setattr(client, "_post", fake_post)

    client.get_recharge_config()
    client.create_recharge_intent(tier="1000", idempotency_key="recharge-1")
    client.get_recharge_history(limit=10, offset=20)
    client.get_recharge_detail("314ac879-fbc8-441d-b67d-83a82b51f6ea")
    client.confirm_recharge_payment("pi_123")

    assert calls == [
        ("GET", "/api/v1/recharge/config", None),
        (
            "POST",
            "/api/v1/recharge/create-intent",
            {"tier": "1000", "idempotencyKey": "recharge-1"},
        ),
        ("GET", "/api/v1/recharge/history", {"limit": 10, "offset": 20}),
        ("GET", "/api/v1/recharge/orders/314ac879-fbc8-441d-b67d-83a82b51f6ea", None),
        ("POST", "/api/v1/recharge/confirm", {"paymentIntentId": "pi_123"}),
    ]
    client.close()


def test_space_app_directory_uses_canonical_api(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    def fake_get(path, params=None):
        calls.append((path, params))
        return {"apps": [], "total": 0}

    monkeypatch.setattr(client, "_get", fake_get)

    client.discover_space_apps(q="trip", limit=12, offset=3)
    client.get_discover_space_app("travel")

    assert calls == [
        ("/api/discover/space-apps", {"q": "trip", "limit": 12, "offset": 3}),
        ("/api/discover/space-apps/travel", None),
    ]
    client.close()


def test_space_app_command_introspection_needs_only_the_bearer_token(monkeypatch):
    client = ShadowClient("https://example.com", "test-token")
    calls = []

    class Response:
        def raise_for_status(self):
            return None

        def json(self):
            return {"active": True}

    def fake_post(path, headers=None, json=None):
        calls.append((path, headers, json))
        return Response()

    monkeypatch.setattr(client._http, "post", fake_post)

    assert client.introspect_space_app_token("command-token") == {"active": True}
    assert calls == [
        (
            "/api/space-apps/commands/introspect",
            {"Authorization": "Bearer command-token"},
            None,
        )
    ]
    client.close()


def test_sandbox_job_routes(monkeypatch):
    client = ShadowClient("https://example.com", "token")
    requests = []

    def record(method, path, **kwargs):
        requests.append((method, path, kwargs))
        return {"id": "job", "queueUntil": "2026-12-25T00:15:00Z", "artifactExpiresAt": None}

    monkeypatch.setattr(client, "_request", record)
    client.submit_sandbox_job(task="text-stats", input="hello", idempotency_key="unique")
    receipt = client.get_sandbox_job("job")
    assert receipt["queueUntil"] and receipt["artifactExpiresAt"] is None
    client.cancel_sandbox_job("job")
    client.get_sandbox_job_artifact("job")
    client.get_sandbox_job_logs("job")
    client.submit_sandbox_job(task="python", input="", idempotency_key="code", files=[], outputs=["a"])
    assert requests[-1][2]["json"]["outputs"] == ["a"]
    base = "/api/cloud/sandbox-jobs"
    assert [(method, path) for method, path, _ in requests] == [
        ("POST", base),
        ("GET", base + "/job"),
        ("POST", base + "/job/cancel"),
        ("GET", base + "/job/artifact"),
        ("GET", base + "/job/logs"),
        ("POST", base),
    ]
    assert requests[0][2]["headers"]["Idempotency-Key"] == "unique"
    assert requests[0][2]["json"] == {"task": "text-stats", "input": "hello", "timeoutSeconds": 30}


def test_sandbox_workspace_revisions(monkeypatch):
    client = ShadowClient("https://example.com", "token")
    calls = []

    def record(method, path, **options):
        calls.append((method, path, options))
        return {"items": [], "next": None}

    monkeypatch.setattr(client, "_request", record)
    workspace = {"workspaceId": "ws", "revision": 1, "writeBack": True}
    client.create_sandbox_workspace("test")
    client.list_sandbox_workspaces()
    client.get_sandbox_workspace("ws", 1)
    client.replace_sandbox_workspace("ws", 1, [])
    client.submit_sandbox_job(task="node", input="", outputs=["a"], idempotency_key="key", workspace=workspace)
    base = "/api/cloud/sandbox-workspaces"
    assert calls[1][2]['params'] == {'limit': 100}
    assert [(m, p) for m, p, _ in calls[:4]] == [
        ("POST", base), ("GET", base), ("GET", base + "/ws"), ("PUT", base + "/ws")
    ]
    assert calls[2][2]["params"] == {"revision": 1}
    assert calls[3][2]["json"] == {"revision": 1, "files": []}
    assert calls[4][2]["json"]["workspace"] == workspace

    client.list_sandbox_history("ws", 4)
    client.restore_sandbox_workspace("ws", 4, 2)
    assert calls[-2][2]["params"] == {"before": 4}
    assert calls[-1][2]["json"] == {"revision": 4, "from": 2}


def test_workspace_binary_transfers(monkeypatch):
    from io import BytesIO
    import httpx

    client = ShadowClient("https://example.com", "token")
    data = bytes(range(256)) * 512

    def respond(request):
        if request.url.path.endswith("/quota/usage"):
            return httpx.Response(200, json={"bytes": len(data)})
        assert request.url.params["path"] == "a/目录/input.bin"
        if request.method == "PUT":
            assert request.read() == data
        if request.method == "GET":
            return httpx.Response(200, content=data)
        return httpx.Response(200, json={"revision": 2})

    with httpx.Client(base_url="https://example.com", transport=httpx.MockTransport(respond)) as http:
        monkeypatch.setattr(client, "_http", http)
        path = "a/目录/input.bin"
        client.upload_sandbox_file("ws", 1, path, BytesIO(data))
        assert b"".join(client.download_sandbox_file("ws", 2, path)) == data
        assert client.get_sandbox_usage()["bytes"] == len(data)
        client.delete_sandbox_file("ws", 2, path)


def test_hosting_revisions(monkeypatch):
    calls = []
    client = ShadowClient("https://example.com", "token")

    def record(method, url, **kwargs):
        calls.append((method, url, kwargs))
        return {"computers": [], "revisions": [], "next": None}

    monkeypatch.setattr(client, "_request", record)
    client.list_harness_releases()
    client.create_hosting("demo", "probe", "create")
    client.publish_hosting_revision("host", 1, "second", "publish")
    client.control_hosting("host", 2, "rollback", "rollback", revision=1)
    client.get_hosting("host")
    client.get_computer_control()
    client.create_managed_computer("key", workspace_id="w")
    client.provision_computer_hosting("a/b", 1, "release")
    client.control_managed_computer("a/b", 3, "sleep")
    client.create_computer_access("a/b", "port", port=8080)
    client.publish_computer_app("a/b", 0, 1, "server.js")
    client.unpublish_computer_app("a/b", 1)
    client.get_computer_app_logs("a/b")
    client.rollback_computer_app("a/b", 4, 1)
    client.bind_computer_domain("a/b", 5, "site.test")
    client.verify_computer_domain("a/b", 5, "site.test")
    client.remove_computer_domain("a/b", 5, "site.test")
    assert calls[4][2]['params'] == calls[5][2]['params'] == {'limit': 100}
    assert [c[0] for c in calls[14:17]] == ["PUT", "POST", "DELETE"]
    assert calls[14][1] == "/api/cloud/computers/a%2Fb/app/domain"
    client.publish_computer_app("a/b", 5, 2, env={"API_TOKEN": None})
    assert calls[-1][2]["json"]["env"] == {"API_TOKEN": None}
    client.create_managed_computer("new", name="Static", template="static", launch=True)
    client.provision_computer_runtime("a/b")
    client.control_computer_agent("a/b", 2, "start")
    client.enable_project_agent("a/b", 4)
    client.send_project_turn("a/b", "turn", "draft", 4)
    client.list_project_turns("a/b", "previous")
    client.cancel_project_turn("a/b", "t/x")
    client.list_project_rooms()
    client.list_project_triggers("a/b")
    client.create_project_trigger("a/b", {"kind": "webhook", "prompt": "draft"})
    client.change_project_trigger("a/b", "t/x", 2, "pause")
    client.delegate_project_message("a/b", "t/x", "m", "test")
    client.fire_project_webhook("t/x", "fixture", "evt")
    client.list_application_grants("a/b")
    client.approve_application_grant("a/b", "challenge")
    client.get_application_session("proof")
    client.send_application_turn("proof", "receipt", "draft", 3)
    client.cancel_application_turn("proof", "t/x")
    client.disconnect_application("proof")
    client.revoke_application_grant("a/b", "g/h")
    assert calls[33][2]["headers"]["Authorization"] == "Bearer application_proof"
    assert calls[35][1].endswith("/applications/turns/t%2Fx/cancel")
    assert calls[37][1].endswith("/a%2Fb/applications/g%2Fh")
    assert calls[28][1].endswith("/triggers/t%2Fx")
    assert calls[29][1].endswith("/triggers/t%2Fx/messages")
    assert calls[30][2]["headers"] == {"Idempotency-Key": "evt", "Authorization": "Bearer fixture"}
    assert calls[21][:2] == ("PUT", "/api/cloud/computers/a%2Fb/agent")
    assert calls[22][2]["json"] == {"revision": 4, "text": "draft", "clientId": "turn"}
    assert calls[23][2]["params"] == {"before": "previous"}
    assert calls[24][1] == "/api/cloud/computers/a%2Fb/turns/t%2Fx/cancel"
    assert calls[18][2]["json"] == {"name": "Static", "template": "static", "launch": True}
    assert calls[19][:2] == ("PUT", "/api/cloud/computers/a%2Fb/runtime")
    assert calls[20][:2] == ("POST", "/api/cloud/computers/a%2Fb/agent/actions")
    assert calls[12][:2] == ("GET", "/api/cloud/computers/a%2Fb/app/logs")
    assert calls[13][2]["json"] == {"generation": 4, "rollbackTo": 1}
    assert calls[10][:2] == ("PUT", "/api/cloud/computers/a%2Fb/app")
    assert calls[11][:2] == ("DELETE", "/api/cloud/computers/a%2Fb/app")
    assert calls[9][:2] == ("POST", "/api/cloud/computers/a%2Fb/access")
    assert calls[9][2]["json"] == {"mode": "port", "port": 8080}
    assert calls[8][:2] == ("POST", "/api/cloud/computers/a%2Fb/actions")
    assert calls[8][2]["json"] == {"generation": 3, "action": "sleep"}
    assert calls[5][1] == "/api/cloud/computers"
    assert calls[6][2]["headers"]["Idempotency-Key"] == "key"
    assert calls[7][:2] == ("PUT", "/api/cloud/computers/a%2Fb/hosting")
    assert calls[0][1] == "/api/cloud/hostings/releases"
    assert calls[2][2]["headers"]["Idempotency-Key"] == "publish"
    assert calls[3][2]["json"] == {"generation": 2, "action": "rollback", "revision": 1}
    assert calls[4][1] == "/api/cloud/hostings/host"


def test_file_tokens_require_the_exact_origin(monkeypatch):
    import httpx
    seen = []

    def download(url, **kwargs):
        seen.append(kwargs["headers"])
        return httpx.Response(200, content=b"x", request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx, "get", download)
    with ShadowClient("https://files.test", "one") as client:
        for url in ("https://files.test.example/image", "https://files.test:444/image", "http://files.test/image"):
            client.download_file(url)
        client.download_file("/image")
    assert seen == [None, None, None, {"Authorization": "Bearer one"}]


def test_account_errors_share_the_http_status_and_application_code():
    import httpx
    import pytest
    from shadowob_sdk import ShadowPlatformClient, ShadowRequestError

    def expired(request):
        return httpx.Response(401, json={"code": "EXPIRED"})

    with ShadowPlatformClient("https://account.test", transport=httpx.MockTransport(expired)) as client:
        with pytest.raises(httpx.HTTPStatusError) as caught:
            client.me()
        assert isinstance(caught.value, ShadowRequestError)
        assert (caught.value.status, caught.value.code) == (401, "EXPIRED")


def test_account_rate_limit_is_surfaced_without_resending():
    import httpx
    import pytest
    from shadowob_sdk import ShadowPlatformClient, ShadowRequestError

    for header, expected in [("42", 42), ("-2", None), ("120seconds", None), ("9999999999", None)]:
        calls = []

        def throttled(request):
            calls.append(request.method)
            return httpx.Response(429, headers={"Retry-After": header}, json={"code": "RATE_LIMITED"})

        with ShadowPlatformClient("https://account.test", transport=httpx.MockTransport(throttled)) as client:
            with pytest.raises(ShadowRequestError) as caught:
                client.business.get_wallet()
            assert (caught.value.status, caught.value.code) == (429, "RATE_LIMITED")
            assert caught.value.retry_after_seconds == expected
            assert calls == ["GET"]
