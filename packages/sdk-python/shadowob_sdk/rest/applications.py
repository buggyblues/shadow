from __future__ import annotations

from ..errors import require_success

import json
import os
from typing import Any
from ..types import ShadowAddSpaceBotsResult
from .transport import RestTransport


class ApplicationsMethods(RestTransport):
    def list_space_apps(self, server_id_or_slug: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id_or_slug}/space-apps")

    def list_space_app_summaries(self, server_id_or_slug: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id_or_slug}/space-apps?summary=1")

    def list_space_app_catalog(self, server_id_or_slug: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id_or_slug}/space-apps/catalog")

    def discover_space_app(
        self,
        server_id_or_slug: str,
        *,
        manifest_url: str | None = None,
        manifest: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if manifest_url:
            payload["manifestUrl"] = manifest_url
        if manifest is not None:
            payload["manifest"] = manifest
        return self._post(f"/api/servers/{server_id_or_slug}/space-apps/discover", json=payload)

    def install_space_app(
        self,
        server_id_or_slug: str,
        *,
        manifest_url: str | None = None,
        manifest: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if manifest_url:
            payload["manifestUrl"] = manifest_url
        if manifest is not None:
            payload["manifest"] = manifest
        return self._post(f"/api/servers/{server_id_or_slug}/space-apps", json=payload)

    def install_space_app_from_catalog(
        self,
        server_id_or_slug: str,
        catalog_entry_id: str,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        return self._post(
            f"/api/servers/{server_id_or_slug}/space-apps/catalog/{catalog_entry_id}/install",
            json=payload,
        )

    def get_space_app(self, server_id_or_slug: str, app_key: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id_or_slug}/space-apps/{app_key}")

    def delete_space_app(self, server_id_or_slug: str, app_key: str) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id_or_slug}/space-apps/{app_key}")

    def grant_space_app_to_bot(
        self,
        server_id_or_slug: str,
        app_key: str,
        *,
        bot_id: str,
        permissions: list[str],
        resource_rules: dict[str, Any] | None = None,
        approval_mode: str = "none",
        expires_at: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "botId": bot_id,
            "permissions": permissions,
            "approvalMode": approval_mode,
        }
        if resource_rules is not None:
            payload["resourceRules"] = resource_rules
        if expires_at:
            payload["expiresAt"] = expires_at
        return self._post(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/grants",
            json=payload,
        )

    def update_space_app_access_policy(
        self,
        server_id_or_slug: str,
        app_key: str,
        *,
        default_permissions: list[str],
        default_approval_mode: str = "none",
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/access-policy",
            json={
                "defaultPermissions": default_permissions,
                "defaultApprovalMode": default_approval_mode,
            },
        )

    def approve_space_app_command(
        self,
        server_id_or_slug: str,
        app_key: str,
        *,
        command_name: str,
        bot_id: str | None = None,
        remember: bool = True,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "commandName": command_name,
            "remember": remember,
        }
        if bot_id is not None:
            payload["botId"] = bot_id
        return self._post(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/approvals",
            json=payload,
        )

    def get_space_app_skills(
        self, server_id_or_slug: str, app_key: str
    ) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/skills")

    def create_space_app_launch(
        self, server_id_or_slug: str, app_key: str
    ) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch")

    def list_space_app_launch_members(
        self, server_id_or_slug: str, app_key: str, launch_token: str
    ) -> dict[str, Any]:
        response = self._http.get(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch/members",
            headers={"Authorization": f"Bearer {launch_token}"},
        )
        require_success(response)
        return response.json()

    def list_space_app_launch_channels(
        self, server_id_or_slug: str, app_key: str, launch_token: str
    ) -> dict[str, Any]:
        response = self._http.get(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch/channels",
            headers={"Authorization": f"Bearer {launch_token}"},
        )
        require_success(response)
        return response.json()

    def get_space_app_launch_message(
        self,
        server_id_or_slug: str,
        app_key: str,
        launch_token: str,
        message_id: str,
    ) -> dict[str, Any]:
        response = self._http.get(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch/messages/{message_id}",
            headers={"Authorization": f"Bearer {launch_token}"},
        )
        require_success(response)
        return response.json()

    def ensure_space_app_launch_channel(
        self,
        server_id_or_slug: str,
        app_key: str,
        launch_token: str,
        *,
        dedupe_key: str,
        name: str,
        topic: str | None = None,
        is_private: bool = True,
        member_user_ids: list[str] | None = None,
        sync_members: bool = False,
    ) -> dict[str, Any]:
        response = self._http.post(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch/channels/ensure",
            headers={"Authorization": f"Bearer {launch_token}"},
            json={
                "dedupeKey": dedupe_key,
                "name": name,
                "topic": topic,
                "isPrivate": is_private,
                "memberUserIds": member_user_ids or [],
                "syncMembers": sync_members,
            },
        )
        require_success(response)
        return response.json()

    def create_space_app_launch_poll(
        self,
        server_id_or_slug: str,
        app_key: str,
        launch_token: str,
        *,
        channel_id: str,
        question: str,
        answers: list[str | dict[str, Any]],
        allow_multiselect: bool = False,
        duration_hours: int = 24,
    ) -> dict[str, Any]:
        normalized_answers = [
            {"text": answer} if isinstance(answer, str) else answer for answer in answers
        ]
        response = self._http.post(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/launch/polls",
            headers={"Authorization": f"Bearer {launch_token}"},
            json={
                "channelId": channel_id,
                "question": question,
                "answers": normalized_answers,
                "allowMultiselect": allow_multiselect,
                "durationHours": duration_hours,
            },
        )
        require_success(response)
        return response.json()

    def introspect_space_app_token(self, token: str) -> dict[str, Any]:
        response = self._http.post(
            "/api/space-apps/commands/introspect",
            headers={"Authorization": f"Bearer {token}"},
        )
        require_success(response)
        return response.json()

    def call_space_app_command(
        self,
        server_id_or_slug: str,
        app_key: str,
        command_name: str,
        *,
        input: Any | None = None,
        channel_id: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"input": input if input is not None else {}}
        if channel_id:
            payload["channelId"] = channel_id
        return self._post(
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/commands/{command_name}",
            json=payload,
        )

    def call_space_app_command_multipart(
        self,
        server_id_or_slug: str,
        app_key: str,
        command_name: str,
        *,
        input: Any | None = None,
        file: bytes | str | os.PathLike[str] | Any,
        file_field: str = "file",
        filename: str | None = None,
        content_type: str | None = None,
        channel_id: str | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"input": json.dumps(input if input is not None else {})}
        if channel_id:
            data["channelId"] = channel_id
        return self._multipart_request(
            "POST",
            f"/api/servers/{server_id_or_slug}/space-apps/{app_key}/commands/{command_name}",
            files={
                file_field: self._file_upload_tuple(
                    file, filename=filename, content_type=content_type
                )
            },
            data=data,
        )

    def update_server(self, server_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._patch(f"/api/servers/{server_id}", json=kwargs)

    def delete_server(self, server_id: str) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id}")

    def join_server(self, server_id: str, invite_code: str) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/join", json={"inviteCode": invite_code})

    def request_server_access(self, server_id_or_slug: str) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id_or_slug}/join-requests")

    def review_server_join_request(
        self, request_id: str, status: str
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/join-requests/{request_id}", json={"status": status}
        )

    def leave_server(self, server_id: str) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/leave")

    def get_members(self, server_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/members")

    def update_member(
        self, server_id: str, user_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._patch(f"/api/servers/{server_id}/members/{user_id}", json=kwargs)

    def kick_member(self, server_id: str, user_id: str) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id}/members/{user_id}")

    def regenerate_invite_code(self, server_id: str) -> dict[str, Any]:
        return self._post(f"/api/servers/{server_id}/invite/regenerate")

    def add_space_bots(
        self, server_id: str, bot_ids: list[str]
    ) -> ShadowAddSpaceBotsResult | dict[str, Any]:
        """Add owned or actively rented Bots to a Space as any Space member."""
        return self._post(
            f"/api/servers/{server_id}/bots", json={"botIds": bot_ids}
        )
