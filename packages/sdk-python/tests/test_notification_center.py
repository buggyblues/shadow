import json
from typing import get_args, get_type_hints

import httpx
import pytest

from shadowob_sdk import ShadowClient, ShadowPlatformClient, ShadowPlatformNotification

ORIGIN = "https://hub.test"
CENTER = "/api/v1/notification-center"
ITEM = "470e8400-e29b-41d4-a716-446655440001"


def test_one_session_only_center_preserves_zero_count_mode_and_false():
    calls = []
    page = {"items": [], "nextCursor": None, "watermark": None, "unreadCount": 3}

    def handle(request):
        assert request.headers["origin"] == ORIGIN
        assert "authorization" not in request.headers
        calls.append((request.method, request.url.raw_path.decode()))
        return httpx.Response(200, json=page)

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        assert client.list_notifications(limit=0) == page
        client.list_notifications()
        client.list_notifications("session_2-page", limit=50, unread_only=False)
        client.list_notifications(unread_only=True)
    assert calls == [
        ("GET", CENTER + "?limit=0"),
        ("GET", CENTER),
        ("GET", CENTER + "?cursor=session_2-page&limit=50&unreadOnly=false"),
        ("GET", CENTER + "?unreadOnly=true"),
    ]
    assert not hasattr(ShadowClient, "list_notifications")
    assert not hasattr(ShadowPlatformClient, "notifications")


def test_item_read_and_read_all_send_independent_json_without_advancing_channels():
    calls = []

    def handle(request):
        assert request.headers["origin"] == ORIGIN
        assert request.headers["content-type"] == "application/json"
        assert "authorization" not in request.headers
        calls.append((request.method, request.url.path, json.loads(request.content)))
        return httpx.Response(200, json={"updated": int(len(calls) == 1), "unreadCount": 1})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        assert client.read_notification(ITEM) == {"updated": 1, "unreadCount": 1}
        assert client.read_notification(ITEM) == {"updated": 0, "unreadCount": 1}
        client.read_notifications("watermark_1-A")
        with pytest.raises(ValueError):
            client.read_notification("../read-all")
    assert calls == [
        ("PUT", CENTER + "/" + ITEM + "/read", {}),
        ("PUT", CENTER + "/" + ITEM + "/read", {}),
        ("PUT", CENTER + "/read-all", {"through": "watermark_1-A"}),
    ]


def test_each_notification_kind_is_tied_to_its_target():
    targets = {}
    for variant in get_args(ShadowPlatformNotification):
        fields = get_type_hints(variant)
        target = get_type_hints(fields["target"])["type"]
        for kind in get_args(fields["kind"]):
            assert kind not in targets
            targets[kind] = get_args(target)[0]
    assert len(targets) == 21
    assert targets["project.invited"] == targets["project.accepted"] == "projectInvitation"
    assert targets["project.mention"] == targets["project.reply"] == "project"
    assert targets["dm.message"] == targets["message.reply"] == "message"
    assert targets["friend.requested"] == "friendRequest"
    assert targets["channel.join_approved"] == "channelRequest"
    assert targets["server.join_requested"] == "serverRequest"
    assert targets["order.shipped"] == "order"
    assert targets["creator.followed"] == "creator"
    assert targets["note.liked"] == "note"
