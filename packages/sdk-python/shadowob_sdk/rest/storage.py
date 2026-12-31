from __future__ import annotations

import json
import mimetypes
import os
from pathlib import Path
from typing import Any
import httpx

from ..errors import require_success
from .messaging import MessagingMethods


class StorageMethods(MessagingMethods):
    # ── Media ────────────────────────────────────────────────────────────

    def upload_media(
        self,
        file_bytes: bytes | str | os.PathLike[str] | Any,
        filename: str,
        content_type: str,
        message_id: str | None = None,
        *,
        kind: str | None = None,
        duration_ms: int | None = None,
        waveform_peaks: list[float] | None = None,
        transcript_text: str | None = None,
        transcript_language: str | None = None,
        transcript_source: str | None = None,
    ) -> dict[str, Any]:
        files = {
            "file": self._file_upload_tuple(
                file_bytes, filename=filename, content_type=content_type
            )
        }
        data: dict[str, Any] = {}
        if message_id:
            data["messageId"] = message_id
        if kind:
            data["kind"] = kind
        if duration_ms is not None:
            data["durationMs"] = str(duration_ms)
        if waveform_peaks is not None:
            data["waveformPeaks"] = json.dumps(waveform_peaks)
        if transcript_text is not None:
            data["transcriptText"] = transcript_text
        if transcript_language is not None:
            data["transcriptLanguage"] = transcript_language
        if transcript_source is not None:
            data["transcriptSource"] = transcript_source
        return self._multipart_request(
            "POST",
            "/api/media/upload",
            files=files,
            data=data,
        )

    def send_voice_message(
        self,
        channel_id: str,
        file_bytes: bytes | str | os.PathLike[str] | Any,
        filename: str,
        content_type: str,
        *,
        duration_ms: int,
        thread_id: str | None = None,
        reply_to_id: str | None = None,
        waveform_peaks: list[float] | None = None,
        transcript_text: str | None = None,
        transcript_language: str | None = None,
        transcript_source: str | None = None,
    ) -> dict[str, Any]:
        message = self.send_message(
            channel_id,
            "\u200b",
            thread_id=thread_id,
            reply_to_id=reply_to_id,
        )
        self.upload_media(
            file_bytes,
            filename,
            content_type,
            message.get("id"),
            kind="voice",
            duration_ms=duration_ms,
            waveform_peaks=waveform_peaks,
            transcript_text=transcript_text,
            transcript_language=transcript_language,
            transcript_source=transcript_source,
        )
        return self.get_message(message["id"])

    def mark_voice_played(
        self,
        attachment_id: str,
        *,
        position_ms: int | None = None,
        completed: bool | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if position_ms is not None:
            payload["positionMs"] = position_ms
        if completed is not None:
            payload["completed"] = completed
        return self._put(f"/api/attachments/{attachment_id}/voice-playback", json=payload)

    def request_voice_transcript(
        self, attachment_id: str, *, language: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"mode": "server"}
        if language is not None:
            payload["language"] = language
        return self._post(f"/api/attachments/{attachment_id}/transcript", json=payload)

    def update_voice_transcript(
        self,
        attachment_id: str,
        *,
        text: str,
        language: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"text": text}
        if language is not None:
            payload["language"] = language
        if source is not None:
            payload["source"] = source
        return self._put(f"/api/attachments/{attachment_id}/transcript", json=payload)

    def resolve_attachment_media_url(
        self,
        attachment_id: str,
        *,
        disposition: str = "inline",
        variant: str | None = None,
    ) -> dict[str, Any]:
        path = f"/api/attachments/{attachment_id}/media-url"
        params: dict[str, Any] = {"disposition": disposition}
        if variant:
            params["variant"] = variant
        return self._get(path, params=params)

    def resolve_workspace_media_url(
        self,
        server_id: str,
        file_id: str,
        *,
        disposition: str = "inline",
        content_ref: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"disposition": disposition}
        if content_ref:
            params["contentRef"] = content_ref
        path = f"/api/servers/{server_id}/workspace/files/{file_id}/media-url"
        return self._get(path, params=params)

    def download_file(self, file_url: str) -> dict[str, Any]:
        full_url = f"{self._base_url}{file_url}" if file_url.startswith("/") else file_url
        target, origin = httpx.URL(full_url), httpx.URL(self._base_url)
        headers = (
            {"Authorization": f"Bearer {self._token}"}
            if (target.scheme, target.host, target.port) == (origin.scheme, origin.host, origin.port)
            else None
        )
        resp = httpx.get(
            full_url,
            headers=headers,
            follow_redirects=True,
            timeout=self._http.timeout,
        )
        require_success(resp)
        return {
            "buffer": resp.content,
            "contentType": resp.headers.get("content-type", "application/octet-stream"),
            "filename": self._filename_from_response(resp, full_url),
        }

    def upload_media_from_url(
        self,
        media_url: str,
        message_id: str | None = None,
        *,
        kind: str | None = None,
        duration_ms: int | None = None,
        waveform_peaks: list[float] | None = None,
        transcript_text: str | None = None,
        transcript_language: str | None = None,
        transcript_source: str | None = None,
    ) -> dict[str, Any]:
        normalized = media_url.strip()
        if normalized.upper().startswith("MEDIA:"):
            normalized = normalized.split(":", 1)[1].strip()
        if normalized.startswith("file://"):
            normalized = normalized.removeprefix("file://")
        if normalized.startswith("~"):
            normalized = os.path.expanduser(normalized)

        if self._is_shadow_private_media_url(normalized):
            downloaded = self.download_file(normalized)
            return self.upload_media(
                downloaded["buffer"],
                downloaded["filename"],
                downloaded["contentType"],
                message_id,
                kind=kind,
                duration_ms=duration_ms,
                waveform_peaks=waveform_peaks,
                transcript_text=transcript_text,
                transcript_language=transcript_language,
                transcript_source=transcript_source,
            )

        if normalized.startswith(("http://", "https://")):
            resp = httpx.get(normalized, follow_redirects=True, timeout=self._http.timeout)
            require_success(resp)
            content_type = resp.headers.get("content-type", "application/octet-stream")
            filename = self._filename_from_response(resp, normalized)
            return self.upload_media(
                resp.content,
                filename,
                content_type,
                message_id,
                kind=kind,
                duration_ms=duration_ms,
                waveform_peaks=waveform_peaks,
                transcript_text=transcript_text,
                transcript_language=transcript_language,
                transcript_source=transcript_source,
            )

        path = Path(normalized).expanduser()
        if not path.is_absolute():
            path = Path.cwd() / path
        filename = path.name
        content_type = mimetypes.guess_type(filename)[0] or "application/octet-stream"
        return self.upload_media(
            path.read_bytes(),
            filename,
            content_type,
            message_id,
            kind=kind,
            duration_ms=duration_ms,
            waveform_peaks=waveform_peaks,
            transcript_text=transcript_text,
            transcript_language=transcript_language,
            transcript_source=transcript_source,
        )

    # ── Workspace ────────────────────────────────────────────────────────

    def get_workspace(self, server_id: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id}/workspace")

    def update_workspace(self, server_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._patch(f"/api/servers/{server_id}/workspace", json=kwargs)

    def get_workspace_tree(self, server_id: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id}/workspace/tree")

    def get_workspace_stats(self, server_id: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id}/workspace/stats")

    def get_workspace_children(
        self, server_id: str, parent_id: str | None = None
    ) -> list[dict[str, Any]]:
        params = {}
        if parent_id:
            params["parentId"] = parent_id
        return self._get(
            f"/api/servers/{server_id}/workspace/children", params=params or None
        )

    def batch_workspace_children(
        self, server_id: str, parent_ids: list[str | None]
    ) -> dict[str, list[dict[str, Any]]]:
        return self._post(
            f"/api/servers/{server_id}/workspace/children/batch",
            json={"parentIds": parent_ids},
        )

    def download_workspace(self, server_id: str) -> bytes:
        resp = self._http.get(f"/api/servers/{server_id}/workspace/download")
        require_success(resp)
        return resp.content

    def create_workspace_folder(
        self, server_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/workspace/folders", json=kwargs)

    def update_workspace_folder(
        self, server_id: str, folder_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/{server_id}/workspace/folders/{folder_id}", json=kwargs
        )

    def delete_workspace_folder(
        self, server_id: str, folder_id: str
    ) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id}/workspace/folders/{folder_id}")

    def search_workspace_folders(
        self,
        server_id: str,
        *,
        query: str | None = None,
        search_text: str | None = None,
        limit: int | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {}
        effective_query = search_text if search_text is not None else query
        if effective_query:
            params["searchText"] = effective_query
        if limit is not None:
            params["limit"] = limit
        return self._get(
            f"/api/servers/{server_id}/workspace/folders/search",
            params=params or None,
        )

    def download_workspace_folder(self, server_id: str, folder_id: str) -> bytes:
        resp = self._http.get(
            f"/api/servers/{server_id}/workspace/folders/{folder_id}/download"
        )
        require_success(resp)
        return resp.content

    def create_workspace_file(
        self, server_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/workspace/files", json=kwargs)

    def get_workspace_file(
        self, server_id: str, file_id: str
    ) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id}/workspace/files/{file_id}")

    def search_workspace_files(
        self,
        server_id: str,
        *,
        query: str | None = None,
        search_text: str | None = None,
        parent_id: str | None = None,
        ext: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {}
        effective_query = search_text if search_text is not None else query
        if effective_query:
            params["searchText"] = effective_query
        if parent_id:
            params["parentId"] = parent_id
        if ext:
            params["ext"] = ext
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return self._get(
            f"/api/servers/{server_id}/workspace/files/search",
            params=params or None,
        )

    def download_workspace_file(
        self,
        server_id: str,
        file_id: str,
        *,
        disposition: str = "attachment",
        content_ref: str | None = None,
    ) -> dict[str, Any]:
        signed = self.resolve_workspace_media_url(
            server_id, file_id, disposition=disposition, content_ref=content_ref
        )
        return self.download_file(signed["url"])

    def update_workspace_file(
        self, server_id: str, file_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/{server_id}/workspace/files/{file_id}", json=kwargs
        )

    def delete_workspace_file(
        self, server_id: str, file_id: str
    ) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id}/workspace/files/{file_id}")

    def clone_workspace_file(self, server_id: str, file_id: str) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/workspace/files/{file_id}/clone")

    def paste_workspace_nodes(
        self,
        server_id: str,
        *,
        source_workspace_id: str,
        node_ids: list[str],
        mode: str,
        target_parent_id: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "sourceWorkspaceId": source_workspace_id,
            "nodeIds": node_ids,
            "mode": mode,
        }
        if target_parent_id is not None:
            payload["targetParentId"] = target_parent_id
        return self._post(f"/api/servers/{server_id}/workspace/nodes/paste", json=payload)

    def execute_workspace_commands(
        self, server_id: str, commands: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        return self._post(
            f"/api/servers/{server_id}/workspace/commands",
            json={"commands": commands},
        )

    def upload_workspace_file(
        self,
        server_id: str,
        *,
        file: bytes | str | os.PathLike[str] | Any,
        filename: str | None = None,
        content_type: str | None = None,
        parent_id: str | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {}
        if parent_id is not None:
            data["parentId"] = parent_id
        return self._multipart_request(
            "POST",
            f"/api/servers/{server_id}/workspace/upload",
            files={
                "file": self._file_upload_tuple(
                    file, filename=filename, content_type=content_type
                )
            },
            data=data,
        )
