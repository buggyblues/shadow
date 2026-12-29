from __future__ import annotations

import json
from typing import Any
from .serialization import _compact_json
from .transport import RestTransport


class MessagingMethods(RestTransport):
    # ── Channels ─────────────────────────────────────────────────────────

    def get_server_channels(self, server_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/channels")

    def create_channel(
        self,
        server_id: str,
        *,
        name: str,
        type: str = "text",
        description: str | None = None,
        is_private: bool | None = None,
    ) -> dict[str, Any]:
        """Create a channel as any Space member; existing-channel management stays admin-only."""
        data: dict[str, Any] = {"name": name, "type": type}
        if description:
            data["description"] = description
        if is_private is not None:
            data["isPrivate"] = is_private
        return self._post(f"/api/servers/{server_id}/channels", json=data)

    def get_channel(self, channel_id: str) -> dict[str, Any]:
        return self._get(f"/api/channels/{channel_id}")

    def get_channel_bootstrap(
        self,
        channel_id: str,
        *,
        messages_limit: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if messages_limit is not None:
            params["messagesLimit"] = messages_limit
        return self._get(f"/api/channels/{channel_id}/bootstrap", params=params or None)

    def get_channel_access(self, channel_id: str) -> dict[str, Any]:
        return self._get(f"/api/channels/{channel_id}/access")

    def get_channel_members(self, channel_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/channels/{channel_id}/members")

    def update_channel(self, channel_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._patch(f"/api/channels/{channel_id}", json=kwargs)

    def delete_channel(self, channel_id: str) -> dict[str, Any]:
        return self._delete(f"/api/channels/{channel_id}")

    def reorder_channels(
        self, server_id: str, channel_ids: list[str]
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/{server_id}/channels/positions",
            json={"channelIds": channel_ids},
        )

    def add_channel_member(
        self, channel_id: str, user_id: str
    ) -> dict[str, Any]:
        return self._post(
            f"/api/channels/{channel_id}/members", json={"userId": user_id}
        )

    def request_channel_access(self, channel_id: str) -> dict[str, Any]:
        return self._post(f"/api/channels/{channel_id}/join-requests")

    def review_channel_join_request(
        self, request_id: str, status: str
    ) -> dict[str, Any]:
        return self._patch(
            f"/api/channel-join-requests/{request_id}", json={"status": status}
        )

    def remove_channel_member(
        self, channel_id: str, user_id: str
    ) -> dict[str, Any]:
        return self._delete(f"/api/channels/{channel_id}/members/{user_id}")

    def get_voice_state(self, channel_id: str) -> dict[str, Any]:
        return self._get(f"/api/channels/{channel_id}/voice/state")

    def join_voice_channel(
        self,
        channel_id: str,
        *,
        client_id: str | None = None,
        muted: bool | None = None,
        deafened: bool | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if client_id is not None:
            payload["clientId"] = client_id
        if muted is not None:
            payload["muted"] = muted
        if deafened is not None:
            payload["deafened"] = deafened
        return self._post(f"/api/channels/{channel_id}/voice/join", json=payload)

    def renew_voice_credentials(
        self, channel_id: str, *, client_id: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if client_id is not None:
            payload["clientId"] = client_id
        return self._post(f"/api/channels/{channel_id}/voice/renew", json=payload)

    def leave_voice_channel(
        self, channel_id: str, *, client_id: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if client_id is not None:
            payload["clientId"] = client_id
        return self._post(f"/api/channels/{channel_id}/voice/leave", json=payload)

    def update_voice_state(
        self,
        channel_id: str,
        *,
        client_id: str | None = None,
        muted: bool | None = None,
        deafened: bool | None = None,
        speaking: bool | None = None,
        screen_sharing: bool | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if client_id is not None:
            payload["clientId"] = client_id
        if muted is not None:
            payload["muted"] = muted
        if deafened is not None:
            payload["deafened"] = deafened
        if speaking is not None:
            payload["speaking"] = speaking
        if screen_sharing is not None:
            payload["screenSharing"] = screen_sharing
        return self._patch(f"/api/channels/{channel_id}/voice/state", json=payload)

    # ── Messages ─────────────────────────────────────────────────────────

    def send_message(
        self,
        channel_id: str,
        content: str,
        *,
        thread_id: str | None = None,
        reply_to_id: str | None = None,
        mentions: list[dict[str, Any]] | None = None,
        metadata: dict[str, Any] | None = None,
        attachments: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"content": content}
        if thread_id:
            data["threadId"] = thread_id
        if reply_to_id:
            data["replyToId"] = reply_to_id
        if mentions is not None:
            data["mentions"] = mentions
        if metadata is not None:
            data["metadata"] = metadata
        if attachments is not None:
            data["attachments"] = attachments
        return self._post(f"/api/channels/{channel_id}/messages", json=data)

    def suggest_mentions(
        self,
        channel_id: str,
        trigger: str,
        *,
        query: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"channelId": channel_id, "trigger": trigger}
        if query:
            params["q"] = query
        if limit:
            params["limit"] = limit
        return self._get("/api/mentions/suggest", params=params)

    def resolve_mentions(
        self,
        channel_id: str,
        content: str,
        *,
        mentions: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"channelId": channel_id, "content": content}
        if mentions is not None:
            data["mentions"] = mentions
        return self._post("/api/mentions/resolve", json=data)

    def get_messages(
        self,
        channel_id: str,
        limit: int = 50,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": limit}
        if cursor:
            params["cursor"] = cursor
        return self._get(f"/api/channels/{channel_id}/messages", params=params)

    def get_messages_around(
        self,
        channel_id: str,
        message_id: str,
        limit: int = 50,
    ) -> dict[str, Any]:
        return self._get(
            f"/api/channels/{channel_id}/messages/around/{message_id}",
            params={"limit": limit},
        )

    def get_message(self, message_id: str) -> dict[str, Any]:
        return self._get(f"/api/messages/{message_id}")

    def create_poll(
        self,
        channel_id: str,
        *,
        question: str,
        answers: list[str | dict[str, Any]],
        allow_multiselect: bool = False,
        duration_hours: int = 24,
        layout_type: int = 1,
    ) -> dict[str, Any]:
        payload = {
            "question": question,
            "answers": [
                {"text": answer} if isinstance(answer, str) else _compact_json(answer)
                for answer in answers
            ],
            "allowMultiselect": allow_multiselect,
            "durationHours": duration_hours,
            "layoutType": layout_type,
        }
        return self._post(f"/api/channels/{channel_id}/polls", json=payload)

    def get_poll(self, message_id: str) -> dict[str, Any]:
        return self._get(f"/api/messages/{message_id}/poll")

    def vote_poll(
        self,
        message_id: str,
        *,
        option_ids: list[str] | None = None,
        answer_ids: list[int] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if option_ids is not None:
            payload["optionIds"] = option_ids
        if answer_ids is not None:
            payload["answerIds"] = answer_ids
        return self._post(f"/api/messages/{message_id}/poll/votes", json=payload)

    def remove_poll_vote(self, message_id: str) -> dict[str, Any]:
        return self._delete(f"/api/messages/{message_id}/poll/votes")

    def end_poll(self, message_id: str) -> dict[str, Any]:
        return self._post(f"/api/messages/{message_id}/poll/end")

    def get_poll_voters(
        self,
        message_id: str,
        option_id: str,
        *,
        limit: int | None = None,
        cursor: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if cursor:
            params["cursor"] = cursor
        return self._get(
            f"/api/messages/{message_id}/poll/options/{option_id}/voters",
            params=params or None,
        )

    def submit_interactive_action(
        self,
        message_id: str,
        *,
        block_id: str,
        action_id: str,
        value: str | None = None,
        label: str | None = None,
        values: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"blockId": block_id, "actionId": action_id}
        if value is not None:
            data["value"] = value
        if label is not None:
            data["label"] = label
        if values is not None:
            data["values"] = values
        return self._post(f"/api/messages/{message_id}/interactive", json=data)

    def get_interactive_state(
        self, message_id: str, block_id: str | None = None
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if block_id:
            params["blockId"] = block_id
        return self._get(
            f"/api/messages/{message_id}/interactive-state",
            params=params or None,
        )

    def edit_message(self, message_id: str, content: str) -> dict[str, Any]:
        return self._patch(f"/api/messages/{message_id}", json={"content": content})

    def delete_message(self, message_id: str) -> None:
        self._delete(f"/api/messages/{message_id}")

    # ── Pins ─────────────────────────────────────────────────────────────

    def pin_message(self, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._put(f"/api/channels/{channel_id}/pins/{message_id}")

    def unpin_message(self, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._delete(f"/api/channels/{channel_id}/pins/{message_id}")

    def get_pinned_messages(
        self, channel_id: str, *, limit: int = 30, offset: int = 0
    ) -> dict[str, Any]:
        return self._get(
            f"/api/channels/{channel_id}/pins", params={"limit": limit, "offset": offset}
        )

    # ── Reactions ────────────────────────────────────────────────────────

    def add_reaction(self, message_id: str, emoji: str) -> None:
        self._post(f"/api/messages/{message_id}/reactions", json={"emoji": emoji})

    def remove_reaction(self, message_id: str, emoji: str) -> None:
        self._delete(f"/api/messages/{message_id}/reactions/{emoji}")

    def get_reactions(self, message_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/messages/{message_id}/reactions")

    # ── Threads ──────────────────────────────────────────────────────────

    def list_threads(self, channel_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/channels/{channel_id}/threads")

    def ensure_message_thread(
        self, message_id: str, name: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if name:
            payload["name"] = name
        return self._post(f"/api/messages/{message_id}/thread", json=payload)

    def create_thread(
        self, channel_id: str, name: str, parent_message_id: str
    ) -> dict[str, Any]:
        return self._post(
            f"/api/channels/{channel_id}/threads",
            json={"name": name, "parentMessageId": parent_message_id},
        )

    def get_thread(self, thread_id: str) -> dict[str, Any]:
        return self._get(f"/api/threads/{thread_id}")

    def update_thread(self, thread_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._patch(f"/api/threads/{thread_id}", json=kwargs)

    def delete_thread(self, thread_id: str) -> dict[str, Any]:
        return self._delete(f"/api/threads/{thread_id}")

    def get_thread_messages(
        self, thread_id: str, limit: int = 50, cursor: str | None = None
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {"limit": limit}
        if cursor:
            params["cursor"] = cursor
        return self._get(f"/api/threads/{thread_id}/messages", params=params)

    def send_to_thread(
        self,
        thread_id: str,
        content: str,
        reply_to_id: str | None = None,
        metadata: dict[str, Any] | None = None,
        mentions: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"content": content}
        if reply_to_id:
            payload["replyToId"] = reply_to_id
        if mentions is not None:
            payload["mentions"] = mentions
        if metadata is not None:
            payload["metadata"] = metadata
        return self._post(
            f"/api/threads/{thread_id}/messages", json=payload
        )

    # ── Direct channels ─────────────────────────────────────────────────

    def create_direct_channel(self, user_id: str) -> dict[str, Any]:
        return self._post("/api/channels/dm", json={"userId": user_id})

    def list_direct_channels(self) -> list[dict[str, Any]]:
        return self._get("/api/channels/dm")

    # ── Channel Archive ──────────────────────────────────────────────────

    def archive_channel(
        self, channel_id: str, reason: str | None = None
    ) -> dict[str, Any]:
        body = {"reason": reason} if reason else {}
        return self._post(f"/api/channels/{channel_id}/archive", json=body)

    def unarchive_channel(self, channel_id: str) -> dict[str, Any]:
        return self._post(f"/api/channels/{channel_id}/unarchive")

    def get_archived_channels(self, server_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/channels/archived")
