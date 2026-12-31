from __future__ import annotations

import json
import mimetypes
import os
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse
import httpx

from ..errors import require_success
from ..cloud_operations import CloudOperations
from typing import TypeVar

_Client = TypeVar("_Client", bound="RestTransport")


class RestTransport(CloudOperations):
    """Typed HTTP client for the Shadow server REST API."""

    def __init__(self, base_url: str, token: str, *, timeout: float = 60.0) -> None:
        # Strip trailing /api or /api/
        base_url = base_url.rstrip("/")
        if base_url.endswith("/api"):
            base_url = base_url[:-4]
        self._base_url = base_url
        self._token = token
        self._http = httpx.Client(
            base_url=base_url,
            timeout=timeout,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
        )

    def close(self) -> None:
        self._http.close()

    def __enter__(self: _Client) -> _Client:
        return self

    def __exit__(self, *args: object) -> None:
        self.close()

    # ── internal helpers ─────────────────────────────────────────────────

    def _multipart_request(
        self,
        method: str,
        path: str,
        *,
        files: dict[str, Any],
        data: dict[str, Any] | None = None,
    ) -> Any:
        # Use a one-off request so the JSON Content-Type configured on the client does not
        # leak into multipart uploads.
        resp = httpx.request(
            method,
            f"{self._base_url}{path}",
            headers={"Authorization": f"Bearer {self._token}"},
            files=files,
            data=data,
            timeout=self._http.timeout,
        )
        require_success(resp)
        return resp.json()

    def _is_shadow_private_media_url(self, value: str) -> bool:
        if value.startswith("/shadow/uploads/") or value.startswith("/api/media/signed/"):
            return True
        if not value.startswith(("http://", "https://")):
            return False
        try:
            media = urlparse(value)
            base = urlparse(self._base_url)
        except ValueError:
            return False
        return media.scheme == base.scheme and media.netloc == base.netloc and (
            media.path.startswith("/shadow/uploads/")
            or media.path.startswith("/api/media/signed/")
        )

    @staticmethod
    def _filename_from_response(resp: httpx.Response, fallback_url: str) -> str:
        disposition = resp.headers.get("content-disposition", "")
        if "filename*=UTF-8''" in disposition:
            raw = disposition.split("filename*=UTF-8''", 1)[1].split(";", 1)[0].strip()
            return unquote(raw)
        if 'filename="' in disposition:
            return disposition.split('filename="', 1)[1].split('"', 1)[0]
        if "filename=" in disposition:
            return disposition.split("filename=", 1)[1].split(";", 1)[0].strip()
        parsed = urlparse(fallback_url)
        return unquote(Path(parsed.path).name or "file")

    @staticmethod
    def _file_upload_tuple(
        file: bytes | str | os.PathLike[str] | Any,
        *,
        filename: str | None = None,
        content_type: str | None = None,
    ) -> tuple[str, Any, str]:
        if isinstance(file, bytes):
            final_filename = filename or "file"
            payload: Any = file
        elif isinstance(file, (str, os.PathLike)):
            path = Path(file).expanduser()
            final_filename = filename or path.name
            payload = path.read_bytes()
        else:
            raw_name = getattr(file, "name", None)
            final_filename = filename or (Path(raw_name).name if raw_name else "file")
            payload = file
        final_content_type = (
            content_type
            or mimetypes.guess_type(final_filename)[0]
            or "application/octet-stream"
        )
        return (final_filename, payload, final_content_type)

    @staticmethod
    def _with_aliases(data: dict[str, Any], aliases: dict[str, str]) -> dict[str, Any]:
        payload = dict(data)
        for python_key, api_key in aliases.items():
            if python_key in payload and api_key not in payload:
                payload[api_key] = payload.pop(python_key)
        return payload
