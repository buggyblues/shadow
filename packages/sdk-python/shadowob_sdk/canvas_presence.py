"""Typed HTTP presence and v1 frame codecs. Only the first-party browser opens a stream."""

from __future__ import annotations

import json
import re
from typing import Any, Literal, TypedDict

CANVAS_PRESENCE_PROTOCOL = "ninoid.canvas-presence.v1"
_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)


class _Point(TypedDict):
    x: float
    y: float


class _Pointer(_Point):
    scope: str


class _View(_Point):
    zoom: float
    selection: list[str]


class _Caret(TypedDict):
    node: str
    field: Literal["title", "body"]
    offset: int


class _Operation(TypedDict):
    kind: Literal["selecting", "dragging", "editing", "resizing"]
    scope: str
    nodes: list[str]


class _Activity(_Operation, total=False):
    delta: _Point


class CanvasPresenceState(TypedDict, total=False):
    status: Literal["active", "idle"]
    pointer: _Pointer
    view: _View
    caret: _Caret
    activity: _Activity


class _Exchange(CanvasPresenceState, total=False):
    leave: bool


class CanvasPresenceInput(_Exchange):
    session: str


class _Profile(CanvasPresenceState, total=False):
    role: Literal["owner", "editor", "viewer"]


class CanvasPresencePerson(_Profile):
    id: str
    name: str
    avatarUrl: str | None


class CanvasPresenceResponse(TypedDict):
    people: list[CanvasPresencePerson]


class _Snapshot(CanvasPresenceResponse):
    type: Literal["snapshot"]


class _Patch(CanvasPresenceResponse):
    type: Literal["patch"]
    removed: list[str]


class _Pong(TypedDict):
    type: Literal["pong"]


class _Ping(TypedDict):
    type: Literal["ping"]


class _State(TypedDict):
    type: Literal["state"]
    state: CanvasPresenceState


CanvasPresenceClientFrame = _Ping | _State
CanvasPresenceFrame = _Snapshot | _Patch | _Pong


def _check(condition: object) -> None:
    if not condition:
        raise ValueError("Invalid canvas presence data")


def _text(value: Any, minimum: int = 0) -> bool:
    # Match the JS wire limit in UTF-16 code units, including supplementary characters.
    return (isinstance(value, str) and minimum <= len(value) <= 200
            and len(value.encode("utf-16-le", "surrogatepass")) <= 400)


def _nodes(value: Any) -> bool:
    return isinstance(value, list) and len(value) <= 64 and all(_text(v, 1) for v in value)


def _number(value: Any, lo: float, hi: float) -> bool:
    return type(value) in (int, float) and lo <= value <= hi


def _point(value: Any, *extra: str) -> None:
    _check(isinstance(value, dict) and value.keys() == {"x", "y", *extra}
           and all(_number(value[key], -1_000_000, 1_000_000) for key in ("x", "y")))


def _state(value: Any) -> None:
    _check(isinstance(value, dict) and value.keys() <= {"status", "pointer", "view", "caret", "activity"})
    _check(value.get("status", "active") in ("active", "idle"))
    if "pointer" in value:
        _point(value["pointer"], "scope")
        _check(_text(value["pointer"]["scope"]))
    if "view" in value:
        view = value["view"]
        _point(view, "zoom", "selection")
        _check(_number(view["zoom"], 0.001, 4) and _nodes(view["selection"]))
    if "caret" in value:
        caret = value["caret"]
        _check(isinstance(caret, dict) and caret.keys() == {"node", "field", "offset"}
               and _text(caret["node"], 1) and caret["field"] in ("title", "body")
               and type(caret["offset"]) is int and 0 <= caret["offset"] <= 150000)
    if "activity" in value:
        activity = value["activity"]
        _check(isinstance(activity, dict) and activity.keys() <= {"kind", "nodes", "scope", "delta"}
               and activity.get("kind") in ("selecting", "dragging", "editing", "resizing")
               and _text(activity.get("scope")) and _nodes(activity.get("nodes")) and activity["nodes"])
        if "delta" in activity:
            _point(activity["delta"])


def _presence_request(share_id: str, data: CanvasPresenceInput) -> tuple[str, dict[str, Any]]:
    _check(isinstance(share_id, str) and _UUID.fullmatch(share_id))
    _check(isinstance(data, dict) and isinstance(data.get("session"), str)
           and _UUID.fullmatch(data["session"]) and isinstance(data.get("leave", False), bool))
    _state({k: v for k, v in data.items() if k not in ("session", "leave")})
    return (f"/api/v1/canvas-shares/{share_id.lower()}/presence",
            {**data, "session": data["session"].lower()})


def _people(people: Any, *, stream: bool) -> None:
    _check(isinstance(people, list) and len(people) <= 96)
    seen: set[str] = set()
    for person in people:
        _check(isinstance(person, dict) and _text(person.get("id"), 1) and person["id"] not in seen
               and isinstance(person.get("name"), str) and "avatarUrl" in person
               and (person["avatarUrl"] is None or isinstance(person["avatarUrl"], str)))
        seen.add(person["id"])
        if stream or "role" in person:
            _check(person.get("role") in ("owner", "editor", "viewer"))
        if stream:
            _check("status" in person)
        _state({k: v for k, v in person.items() if k not in ("id", "name", "avatarUrl", "role")})


def _presence_response(value: Any) -> CanvasPresenceResponse:
    _check(isinstance(value, dict) and value.keys() == {"people"})
    _people(value["people"], stream=False)
    return value


def encode_canvas_presence_frame(frame: CanvasPresenceClientFrame) -> str:
    """Encode a state sample or application-level heartbeat, without user identity."""
    _check(isinstance(frame, dict))
    if frame.get("type") == "ping":
        _check(frame.keys() == {"type"})
    else:
        _check(frame.get("type") == "state" and frame.keys() == {"type", "state"})
        _state(frame["state"])
    data = json.dumps(frame, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
    _check(len(data.encode()) <= 64 * 1024)
    return data


def parse_canvas_presence_frame(text: str) -> CanvasPresenceFrame:
    """Decode and validate a v1 text frame before updating a roster."""
    _check(isinstance(text, str) and len(text) <= 4 * 1024 * 1024
           and len(text.encode("utf-16-le", "surrogatepass")) <= 8 * 1024 * 1024)
    frame = json.loads(text)
    _check(isinstance(frame, dict))
    if frame.get("type") == "pong":
        _check(frame.keys() == {"type"})
    else:
        _people(frame.get("people"), stream=True)
        if frame.get("type") == "snapshot":
            _check(frame.keys() == {"type", "people"})
        else:
            _check(frame.get("type") == "patch" and frame.keys() == {"type", "people", "removed"}
                   and isinstance(frame["removed"], list) and all(_text(v, 1) for v in frame["removed"]))
    return frame


def apply_canvas_presence_frame(roster: dict[str, CanvasPresencePerson], frame: CanvasPresenceFrame) -> None:
    """Update a single connection's roster. Changed people replace their entire prior state."""
    if frame["type"] == "pong":
        return
    if frame["type"] == "snapshot":
        roster.clear()
    else:
        for actor in frame["removed"]:
            roster.pop(actor, None)
    roster.update((person["id"], person) for person in frame["people"])
