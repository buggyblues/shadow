from __future__ import annotations

import json
from typing import Any, Callable, ContextManager
import socketio
from .conversations import conversation_watch
from urllib.parse import quote, urlsplit
import httpx
from ..cloud_operations import CloudOperations
from ..business import BusinessClient
from .attachments import AttachmentBody
from ..errors import require_success
from typing import TypeVar

_Client = TypeVar("_Client", bound="AccountTransport")


def _part(value: str) -> str:
    if (not value or value in (".", "..") or any(
        ord(char) < 32 or char in "/\\%?#" for char in value
    )):
        raise ValueError("Invalid route segment")
    return quote(value, safe="")


class AccountTransport(CloudOperations):
    """Use a separate instance per user. The service never returns a reusable browser token."""

    def __init__(self, origin: str, *, transport: httpx.BaseTransport | None = None) -> None:
        target = urlsplit(origin)
        if (not target.hostname or target.username is not None or target.password is not None
                or target.path or target.query or target.fragment
                or origin != f"{target.scheme}://{target.netloc}"
                or str(httpx.URL(origin)) != origin
                or not (target.scheme == "https" or
                        target.scheme == "http" and target.hostname in ("127.0.0.1", "::1", "localhost"))):
            raise ValueError("Expected an exact HTTPS origin or loopback")
        self._watchers: set[socketio.Client] = set()
        self.business = BusinessClient(self._platform, self._download)
        self._http = httpx.Client(base_url=origin, follow_redirects=False, timeout=30,
                                  headers={"Origin": origin}, transport=transport)

    def __enter__(self: _Client) -> _Client:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    def watch_conversation(self, channel_id: str, refresh: Callable[[], None]) -> ContextManager[None]:
        return conversation_watch(self._http, self._watchers, channel_id, refresh)

    def _close_watches(self) -> None:
        while self._watchers:
            self._watchers.pop().disconnect()

    def close(self) -> None:
        self._close_watches()
        self._http.close()

    def _cloud_part(self, value: str) -> str:
        return _part(value)

    def _download(self, path: str) -> bytes:
        response = self._http.get(path)
        require_success(response)
        return response.content

    def _platform(self, path: str, method: str = "GET", body: Any = None,
                  headers: dict[str, str] | None = None) -> Any:
        if path in ("/api/auth/sign-in/email", "/api/auth/sign-up/email",
                    "/api/auth/federation/finish", "/api/auth/sign-out"):
            self._close_watches()
        if isinstance(body, AttachmentBody):
            return self._request(method, path, headers=headers, **body.fields)
        return self._request(method, path, json=body, headers=headers)
