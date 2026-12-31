import json

import httpx
import pytest

from shadowob_sdk import (
    CANVAS_PRESENCE_PROTOCOL,
    ShadowPlatformClient,
    apply_canvas_presence_frame,
    encode_canvas_presence_frame,
    parse_canvas_presence_frame,
)

ORIGIN = "https://studio.example.test:8443"
SHARE = "411eca27-c630-44b9-827a-af07cb559931"
SESSION = "64595308-ccde-480e-b625-ea2515574a00"
PROFILE = {"id": "user", "name": "甲", "avatarUrl": None}
PERSON = {**PROFILE, "role": "editor", "status": "active"}
STATE = {
    "pointer": {"x": 1000000, "y": -1000000, "scope": ""},
    "view": {"x": -2, "y": 5, "zoom": 0.001, "selection": ["a", "b"]},
    "activity": {"kind": "dragging", "nodes": ["a", "b"], "scope": "page", "delta": {"x": -1, "y": 0.5}},
    "caret": {"node": "a", "field": "body", "offset": 150000},
    "status": "active",
}


def test_exchange_with_platform_cookie_and_legacy_http_roster():
    requests = []

    def handle(request):
        if request.url.path == "/api/auth/sign-in/email":
            return httpx.Response(200, json={}, headers={"Set-Cookie": "sid=user; Path=/; Secure; HttpOnly"})
        assert request.method == "POST"
        assert str(request.url) == f"{ORIGIN}/api/v1/canvas-shares/{SHARE}/presence"
        assert request.headers["origin"] == ORIGIN
        assert request.headers["cookie"] == "sid=user"
        assert "authorization" not in request.headers
        data = json.loads(request.content)
        requests.append(data)
        return httpx.Response(200, json={"people": [] if data.get("leave") else [PROFILE]})

    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(handle)) as client:
        client.sign_in("someone@example.test", "example")
        data = {"session": SESSION, **STATE}
        assert client.exchange_canvas_presence(SHARE.upper(), data) == {"people": [PROFILE]}
        assert client.exchange_canvas_presence(SHARE, {"session": SESSION, "leave": True}) == {"people": []}
        for share, invalid in [
            (SHARE + "?x", data), (SHARE, {"session": ".."}), (SHARE, {**data, "leave": 1}),
            (SHARE, {**data, "role": "owner"}),
        ]:
            with pytest.raises(ValueError):
                client.exchange_canvas_presence(share, invalid)
    assert requests == [data, {"session": SESSION, "leave": True}]


def test_http_denial_and_invalid_roster():
    with ShadowPlatformClient(ORIGIN, transport=httpx.MockTransport(lambda _: httpx.Response(403))) as client:
        with pytest.raises(httpx.HTTPStatusError):
            client.exchange_canvas_presence(SHARE, {"session": SESSION})
    invalid = httpx.MockTransport(lambda _: httpx.Response(200, json={"people": [None]}))
    with ShadowPlatformClient(ORIGIN, transport=invalid) as client:
        with pytest.raises(ValueError):
            client.exchange_canvas_presence(SHARE, {"session": SESSION})


def test_encode_strict_bounded_client_frames():
    assert CANVAS_PRESENCE_PROTOCOL == "ninoid.canvas-presence.v1"
    frame = {"type": "state", "state": STATE}
    assert json.loads(encode_canvas_presence_frame(frame)) == frame
    assert encode_canvas_presence_frame({"type": "ping"}) == '{"type":"ping"}'
    big = ["文" * 200] * 64
    for invalid in [
        {"type": "ping", "state": {}}, {"type": "heartbeat"},
        {"type": "state", "state": {"session": SESSION}},
        {"type": "state", "state": {"role": "owner"}},
        {"type": "state", "state": {"status": "online"}},
        {"type": "state", "state": {"pointer": {**STATE["pointer"], "x": True}}},
        {"type": "state", "state": {"pointer": {**STATE["pointer"], "scope": "😀" * 101}}},
        {"type": "state", "state": {"view": {**STATE["view"], "zoom": 5}}},
        {"type": "state", "state": {"view": {**STATE["view"], "selection": ["a"] * 65}}},
        {"type": "state", "state": {"activity": {**STATE["activity"], "nodes": []}}},
        {"type": "state", "state": {"activity": {**STATE["activity"], "delta": {"x": 0, "y": float("nan")}}}},
        {"type": "state", "state": {"caret": {**STATE["caret"], "offset": -1}}},
        {"type": "state", "state": {
            "activity": {**STATE["activity"], "nodes": big}, "view": {**STATE["view"], "selection": big},
        }},
    ]:
        with pytest.raises(ValueError):
            encode_canvas_presence_frame(invalid)


def test_patch_replaces_transient_fields_and_snapshot_resets_room():
    roster = {}

    def apply(frame):
        apply_canvas_presence_frame(roster, parse_canvas_presence_frame(json.dumps(frame)))

    apply({"type": "snapshot", "people": [{**PERSON, **STATE}, {**PERSON, "id": "other"}]})
    apply({"type": "patch", "people": [{**PERSON, "status": "idle"}], "removed": ["other"]})
    apply({"type": "pong"})
    assert roster == {"user": {**PERSON, "status": "idle"}}
    apply({"type": "snapshot", "people": []})
    assert roster == {}
    for frame in [
        {"type": "patch", "people": []}, {"type": "pong", "people": []},
        {"type": "snapshot", "people": [PERSON, PERSON]}, {"type": "snapshot", "people": [PROFILE]},
        {"type": "snapshot", "people": [{**PERSON, "role": "unknown"}]},
        {"type": "patch", "people": [], "removed": [False]},
    ]:
        with pytest.raises(ValueError):
            apply(frame)
    for invalid in [b"{}", " " * 4194305 + '{"type":"pong"}']:
        with pytest.raises(ValueError):
            parse_canvas_presence_frame(invalid)
