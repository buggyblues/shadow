"""First-party conversation invalidations, scoped to an existing HTTP client."""
from __future__ import annotations

from contextlib import contextmanager
from typing import Any, Callable, Iterator
from uuid import UUID

import httpx
import socketio

from ..business import ACCOUNT_EVENTS


@contextmanager
def conversation_watch(http: httpx.Client, connections: set[socketio.Client],
                       channel_id: str, refresh: Callable[[], None]) -> Iterator[None]:
    """Register first, then fetch the initial state. Re-enter after a disconnect."""
    channel = str(UUID(channel_id))
    origin = str(http.base_url).rstrip("/")
    session_name = ("__Host-shadow-session-token" if origin.startswith("https://")
                    else "shadow-session-token-local")
    cookies = http.build_request("GET", "/socket.io/").headers.get("cookie", "")
    selected = [part.strip() for part in cookies.split(";")
                if part.strip().startswith(session_name + "=")]
    if len(selected) != 1:
        raise PermissionError("A single first-party session is required")
    client = socketio.Client(
        handle_sigint=False, reconnection=False,
        websocket_extra_options={"origin": origin, "redirect_limit": 0},
    )

    def changed(signal: Any) -> None:
        if (client in connections and isinstance(signal, dict)
                and signal.get("channelId") == channel):
            refresh()

    client.on(ACCOUNT_EVENTS["conversationChanged"], changed)
    connections.add(client)
    try:
        client.connect(origin, transports=["websocket"], headers={"Cookie": selected[0]},
                       wait_timeout=5)
        result = client.call(ACCOUNT_EVENTS["watchConversation"],
                             {"channelId": channel, "active": True}, timeout=5)
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise PermissionError("Conversation subscription denied")
        yield
    finally:
        connections.discard(client)
        client.disconnect()
