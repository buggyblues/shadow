import json
from email import policy
from email.parser import BytesParser
from io import BytesIO

import httpx
import pytest

from shadowob_sdk import SHADOW_PROJECT_ATTACHMENT_MAX_BYTES, SHADOW_PROJECT_EMOJI, ShadowPlatformClient

ORIGIN = "https://hub.test"
PROJECT = "P:01"
CHANNEL = "450e8400-e29b-41d4-a716-446655440001"
MESSAGE = "450e8400-e29b-41d4-a716-446655440002"
USER = "450e8400-e29b-41d4-a716-446655440003"
CLIENT_ID = "450e8400-e29b-41d4-a716-446655440004"
BASE = "/api/v1/project-services/P%3A01"
CHANNELS = BASE + "/channels"
ROOM = CHANNELS + "/" + CHANNEL
MESSAGES = ROOM + "/messages"


@pytest.fixture
def session():
    calls = []

    def handle(request):
        assert request.headers["origin"] == ORIGIN
        assert "authorization" not in request.headers
        assert request.headers.get("content-type") == ("application/json" if request.content else None)
        body = json.loads(request.content) if request.content else None
        calls.append((request.method, request.url.raw_path.decode(), body))
        return httpx.Response(200, json={})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        yield client, calls


def test_members_channel_settings_and_archive(session):
    client, calls = session
    client.list_project_members(PROJECT, after=USER, limit=100)
    client.list_project_channels(PROJECT)
    client.create_project_channel(PROJECT, "素材", topic="参考")
    client.update_project_channel(PROJECT, CHANNEL, {"topic": None})
    client.archive_project_channel(PROJECT, CHANNEL)
    assert calls == [
        ("GET", BASE + "/members?after=" + USER + "&limit=100", None),
        ("GET", CHANNELS, None),
        ("POST", CHANNELS, {"name": "素材", "topic": "参考"}),
        ("PATCH", ROOM, {"topic": None}),
        ("DELETE", ROOM, None),
    ]


def test_cursor_directions_and_safe_paths(session):
    client, calls = session
    client.project_channel_messages(PROJECT, "general")
    client.project_channel_messages(PROJECT, CHANNEL, around=MESSAGE)
    client.project_channel_messages(PROJECT, CHANNEL, before=MESSAGE)
    client.project_channel_messages(PROJECT, CHANNEL, after=MESSAGE)
    with pytest.raises(ValueError):
        client.project_channel_messages(PROJECT, CHANNEL, before=MESSAGE, around=MESSAGE)
    with pytest.raises(ValueError):
        client.list_project_channels("%2F")
    with pytest.raises(ValueError):
        client.project_channel_messages(PROJECT, "..")
    with pytest.raises(ValueError):
        client.delete_project_channel_message(PROJECT, CHANNEL, "a/b")
    assert [path for _, path, _ in calls] == [
        CHANNELS + "/general/messages", MESSAGES + "?around=" + MESSAGE,
        MESSAGES + "?before=" + MESSAGE, MESSAGES + "?after=" + MESSAGE,
    ]


def test_send_retry_preserves_mentions_and_reference_and_read_is_channel_local(session):
    client, calls = session
    anchor = {"pageId": "p:1", "nodeId": "node-1"}
    for _ in range(2):
        client.send_project_channel_message(
            PROJECT, CHANNEL, CLIENT_ID, "看这里", reply_to_id=MESSAGE,
            reference=anchor, mention_user_ids=[USER],
        )
    client.edit_project_channel_message(PROJECT, CHANNEL, MESSAGE, "看这里！", 1)
    assert "❤️" in SHADOW_PROJECT_EMOJI
    client.add_project_channel_reaction(PROJECT, CHANNEL, MESSAGE, "❤️")
    client.remove_project_channel_reaction(PROJECT, CHANNEL, MESSAGE, "❤️")
    client.delete_project_channel_message(PROJECT, CHANNEL, MESSAGE)
    client.read_project_channel_messages(PROJECT, CHANNEL, MESSAGE)
    item = MESSAGES + "/" + MESSAGE
    reaction = item + "/reactions/%E2%9D%A4%EF%B8%8F"
    body = {
        "clientId": CLIENT_ID, "content": "看这里", "replyToId": MESSAGE,
        "reference": anchor, "mentionUserIds": [USER],
    }
    assert calls == [
        ("POST", MESSAGES, body),
        ("POST", MESSAGES, body),
        ("PATCH", item, {"content": "看这里！", "revision": 1}),
        ("PUT", reaction, None),
        ("DELETE", reaction, None),
        ("DELETE", item, None),
        ("PUT", ROOM + "/read", {"through": MESSAGE}),
    ]


def test_stale_revision_is_not_retried():
    calls = []

    def conflict(request):
        calls.append(request)
        return httpx.Response(409, json={"code": "MESSAGE_REVISION_CONFLICT"})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(conflict)) as client:
        with pytest.raises(httpx.HTTPStatusError) as exc:
            client.edit_project_channel_message(PROJECT, CHANNEL, MESSAGE, "next", 1)
    assert exc.value.response.status_code == 409
    assert exc.value.response.json()["code"] == "MESSAGE_REVISION_CONFLICT"
    assert len(calls) == 1


def test_filtered_history_and_pin_requests(session):
    client, calls = session
    client.project_channel_messages(PROJECT, CHANNEL, before=MESSAGE, q=" 草 图%_& ")
    client.project_channel_messages(PROJECT, CHANNEL, after=MESSAGE, pinned=True)
    client.project_channel_messages(PROJECT, CHANNEL, thread=MESSAGE)
    client.project_channel_messages(PROJECT, CHANNEL, pinned=False)
    client.pin_project_channel_message(PROJECT, CHANNEL, MESSAGE)
    client.unpin_project_channel_message(PROJECT, CHANNEL, MESSAGE)
    for options in (
        {"q": " "}, {"q": "x" * 129}, {"q": "x", "thread": MESSAGE},
        {"pinned": True, "thread": MESSAGE}, {"around": MESSAGE, "pinned": True},
    ):
        with pytest.raises(ValueError):
            client.project_channel_messages(PROJECT, CHANNEL, **options)
    assert calls == [
        ("GET", MESSAGES + "?before=" + MESSAGE + "&q=%E8%8D%89+%E5%9B%BE%25_%26", None),
        ("GET", MESSAGES + "?after=" + MESSAGE + "&pinned=true", None),
        ("GET", MESSAGES + "?thread=" + MESSAGE, None),
        ("GET", MESSAGES, None),
        ("PUT", MESSAGES + "/" + MESSAGE + "/pin", None),
        ("DELETE", MESSAGES + "/" + MESSAGE + "/pin", None),
    ]


@pytest.mark.parametrize("stream", [False, True])
def test_attachment_multipart_bytes_and_private_download(stream):
    attachment = "450e8400-e29b-41d4-a716-446655440005"
    body = b"\x00\xff\x80\r\n"
    filename = "草图 + 试色.bin"
    calls = []

    def handle(request):
        calls.append(request.method)
        assert request.headers["origin"] == ORIGIN
        assert "authorization" not in request.headers
        path = request.url.raw_path.decode()
        if request.method == "POST":
            assert path == MESSAGES + "/attachments"
            mime = request.headers["content-type"]
            assert mime.startswith("multipart/form-data; boundary=")
            raw = ("Content-Type: " + mime + "\r\n\r\n").encode() + request.content
            form = BytesParser(policy=policy.default).parsebytes(raw)
            fields = {
                field.get_param("name", header="content-disposition"): field
                for field in form.iter_parts()
            }
            assert set(fields) == {"message", "file"}
            assert fields["file"].get_filename() == filename
            assert fields["file"].get_payload(decode=True) == body
            assert json.loads(fields["message"].get_payload(decode=True)) == {
                "clientId": CLIENT_ID, "replyToId": MESSAGE, "mentionUserIds": [USER],
                "reference": {"pageId": "p:1"},
            }
            return httpx.Response(200, json={
                "id": MESSAGE,
                "attachments": [{"id": attachment, "filename": filename,
                                 "contentType": "application/octet-stream", "size": len(body)}],
            })
        assert path == MESSAGES + "/" + MESSAGE + "/attachments/" + attachment
        return httpx.Response(200, content=body, headers={"Content-Type": "application/octet-stream"})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        sent = client.send_project_channel_attachment(
            PROJECT, CHANNEL, CLIENT_ID, filename, BytesIO(body) if stream else body,
            reply_to_id=MESSAGE, mention_user_ids=[USER], reference={"pageId": "p:1"},
        )
        assert sent["attachments"][0]["filename"] == filename
        received = client.download_project_channel_attachment(PROJECT, CHANNEL, sent["id"], attachment)
        assert b"".join(received) == body
    assert calls == ["POST", "GET"]


def test_rejects_invalid_file_and_propagates_an_attachment_access_failure():
    calls = []

    def handle(request):
        calls.append(request.method)
        return httpx.Response(404, json={"code": "PROJECT_OR_RESOURCE_UNAVAILABLE"})

    assert SHADOW_PROJECT_ATTACHMENT_MAX_BYTES == 16777216
    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        for name, data in (
            ("empty.bin", b""), ("dir/file.bin", b"x"), ("bad\nname", b"x"),
            ("图" * 86, b"x"), ("big.bin", bytes(SHADOW_PROJECT_ATTACHMENT_MAX_BYTES + 1)),
        ):
            with pytest.raises(ValueError):
                client.send_project_channel_attachment(PROJECT, CHANNEL, CLIENT_ID, name, data)
        with pytest.raises(ValueError):
            list(client.download_project_channel_attachment(PROJECT, CHANNEL, MESSAGE, "a/b"))
        with pytest.raises(httpx.HTTPStatusError) as error:
            list(client.download_project_channel_attachment(PROJECT, CHANNEL, MESSAGE, USER))
        assert error.value.response.status_code == 404
    assert calls == ["GET"]


def test_project_im(session):
    client, calls = session
    client.project_capabilities(PROJECT)
    client.read_all_project_channels(PROJECT)
    client.project_preferences(PROJECT)
    client.mute_project_channel(PROJECT, CHANNEL, {"enabled": True})
    client.bookmark_project_message(PROJECT, CHANNEL, MESSAGE, {"enabled": True})
    client.update_project_poll(PROJECT, CHANNEL, MESSAGE, {"choices": [2]})
    client.project_voice(PROJECT, CHANNEL)
    assert calls == [
        ("GET", BASE + "/capabilities", None),
        ("PUT", CHANNELS + "/read-all", {}),
        ("GET", BASE + "/preferences", None),
        ("PUT", ROOM + "/mute", {"enabled": True}),
        ("PUT", MESSAGES + "/" + MESSAGE + "/bookmark", {"enabled": True}),
        ("PUT", MESSAGES + "/" + MESSAGE + "/poll", {"choices": [2]}),
        ("POST", ROOM + "/voice", {}),
    ]
