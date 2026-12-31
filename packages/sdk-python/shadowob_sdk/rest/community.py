from __future__ import annotations

import json
from typing import Any
from urllib.parse import quote
from .serialization import _desktop_layout_to_json
from .transport import RestTransport


class CommunityMethods(RestTransport):
    # ── Servers ──────────────────────────────────────────────────────────

    def discover_servers(self) -> list[dict[str, Any]]:
        return self._get("/api/servers/discover")

    def get_server_by_invite(self, invite_code: str) -> dict[str, Any]:
        return self._get(f"/api/servers/invite/{invite_code}")

    def create_server(
        self,
        *,
        name: str,
        slug: str | None = None,
        description: str | None = None,
        is_public: bool | None = None,
    ) -> dict[str, Any]:
        data: dict[str, Any] = {"name": name}
        if slug:
            data["slug"] = slug
        if description:
            data["description"] = description
        if is_public is not None:
            data["isPublic"] = is_public
        return self._post("/api/servers", json=data)

    def list_servers(self) -> list[dict[str, Any]]:
        return self._get("/api/servers")

    def get_server(self, server_id_or_slug: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id_or_slug}")

    def get_server_access(self, server_id_or_slug: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id_or_slug}/access")

    def get_server_desktop_layout(self, server_id_or_slug: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id_or_slug}/desktop-layout")

    def update_server_desktop_layout(self, server_id_or_slug: str, layout: Any) -> dict[str, Any]:
        return self._patch(
            f"/api/servers/{server_id_or_slug}/desktop-layout",
            json=_desktop_layout_to_json(layout),
        )

    def list_server_widgets(self, server_id_or_slug: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id_or_slug}/widgets")

    def get_server_widget_data(
        self,
        server_id_or_slug: str,
        source_id: str,
        *,
        options: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        encoded_source_id = quote(source_id, safe="")
        return self._post(
            f"/api/servers/{server_id_or_slug}/widgets/{encoded_source_id}/data",
            json={"options": options or {}},
        )

    # ── Content subscriptions / feed ────────────────────────────────────

    def list_content_subscriptions(self, *, server_id: str | None = None) -> list[dict[str, Any]]:
        params: dict[str, Any] = {}
        if server_id is not None:
            params["serverId"] = server_id
        return self._get("/api/content-subscriptions", params=params or None)

    def get_content_subscription_defaults(self) -> dict[str, Any]:
        return self._get("/api/content-subscriptions/defaults")

    def update_content_subscription_defaults(
        self,
        *,
        include_kinds: list[str] | None = None,
        push_enabled: bool | None = None,
        digest_mode: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if include_kinds is not None:
            payload["includeKinds"] = include_kinds
        if push_enabled is not None:
            payload["pushEnabled"] = push_enabled
        if digest_mode is not None:
            payload["digestMode"] = digest_mode
        return self._patch("/api/content-subscriptions/defaults", json=payload)

    def get_channel_content_subscription(self, channel_id: str) -> dict[str, Any] | None:
        return self._get(f"/api/channels/{channel_id}/content-subscription")

    def subscribe_channel_content(self, channel_id: str) -> dict[str, Any]:
        return self._post(f"/api/channels/{channel_id}/content-subscription")

    def update_content_subscription(
        self,
        subscription_id: str,
        *,
        status: str | None = None,
        include_kinds: list[str] | None = None,
        exclude_mime_types: list[str] | None = None,
        min_attachment_size: int | None = None,
        max_attachment_size: int | None = None,
        push_enabled: bool | None = None,
        digest_mode: str | None = None,
        last_read_at: str | None = None,
        reset_rules: bool | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if status is not None:
            payload["status"] = status
        if include_kinds is not None:
            payload["includeKinds"] = include_kinds
        if exclude_mime_types is not None:
            payload["excludeMimeTypes"] = exclude_mime_types
        if min_attachment_size is not None:
            payload["minAttachmentSize"] = min_attachment_size
        if max_attachment_size is not None:
            payload["maxAttachmentSize"] = max_attachment_size
        if push_enabled is not None:
            payload["pushEnabled"] = push_enabled
        if digest_mode is not None:
            payload["digestMode"] = digest_mode
        if last_read_at is not None:
            payload["lastReadAt"] = last_read_at
        if reset_rules is not None:
            payload["resetRules"] = reset_rules
        return self._patch(f"/api/content-subscriptions/{subscription_id}", json=payload)

    def delete_content_subscription(self, subscription_id: str) -> dict[str, Any]:
        return self._delete(f"/api/content-subscriptions/{subscription_id}")

    def get_content_feed(
        self,
        *,
        cursor: str | None = None,
        limit: int | None = None,
        kinds: list[str] | None = None,
        channel_id: str | None = None,
        server_id: str | None = None,
        unread_only: bool | None = None,
        sort: str | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if cursor is not None:
            params["cursor"] = cursor
        if limit is not None:
            params["limit"] = limit
        if kinds:
            params["kinds"] = ",".join(kinds)
        if channel_id is not None:
            params["channelId"] = channel_id
        if server_id is not None:
            params["serverId"] = server_id
        if unread_only is not None:
            params["unreadOnly"] = "true" if unread_only else "false"
        if sort is not None:
            params["sort"] = sort
        return self._get("/api/content-feed", params=params)

    def record_content_feed_event(
        self,
        feed_item_id: str,
        *,
        state: str,
        last_position: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"state": state}
        if last_position is not None:
            payload["lastPosition"] = last_position
        return self._post(f"/api/content-feed/{feed_item_id}/events", json=payload)

    def mark_content_feed_read(
        self,
        *,
        feed_item_id: str | None = None,
        channel_id: str | None = None,
        server_id: str | None = None,
        all: bool | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if feed_item_id is not None:
            payload["feedItemId"] = feed_item_id
        if channel_id is not None:
            payload["channelId"] = channel_id
        if server_id is not None:
            payload["serverId"] = server_id
        if all is not None:
            payload["all"] = all
        return self._post("/api/content-feed/read-scope", json=payload)

    # ── Search ───────────────────────────────────────────────────────────

    def search_messages(
        self,
        q: str,
        *,
        server_id: str | None = None,
        channel_id: str | None = None,
        author_id: str | None = None,
        has_attachment: bool | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"q": q}
        if server_id:
            params["serverId"] = server_id
        if channel_id:
            params["channelId"] = channel_id
        if author_id:
            params["authorId"] = author_id
        if has_attachment is not None:
            params["hasAttachment"] = has_attachment
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return self._get("/api/search/messages", params=params)

    # ── Invites ──────────────────────────────────────────────────────────

    def list_invites(self) -> list[dict[str, Any]]:
        return self._get("/api/invite-codes")

    def create_invites(
        self, count: int, note: str | None = None
    ) -> list[dict[str, Any]]:
        data: dict[str, Any] = {"count": count}
        if note:
            data["note"] = note
        return self._post("/api/invite-codes", json=data)

    def deactivate_invite(self, invite_id: str) -> dict[str, Any]:
        return self._patch(f"/api/invite-codes/{invite_id}/deactivate")

    def delete_invite(self, invite_id: str) -> dict[str, Any]:
        return self._delete(f"/api/invite-codes/{invite_id}")

    # ── Friendships ──────────────────────────────────────────────────────

    def send_friend_request(self, user_id: str) -> dict[str, Any]:
        return self._post("/api/friends/request", json={"userId": user_id})

    def accept_friend_request(self, request_id: str) -> dict[str, Any]:
        return self._post(f"/api/friends/{request_id}/accept")

    def reject_friend_request(self, request_id: str) -> dict[str, Any]:
        return self._post(f"/api/friends/{request_id}/reject")

    def remove_friend(self, friendship_id: str) -> dict[str, Any]:
        return self._delete(f"/api/friends/{friendship_id}")

    def list_friends(self) -> list[dict[str, Any]]:
        return self._get("/api/friends")

    def list_pending_friend_requests(self) -> list[dict[str, Any]]:
        return self._get("/api/friends/pending")

    def list_sent_friend_requests(self) -> list[dict[str, Any]]:
        return self._get("/api/friends/sent")

    # ── Discover ─────────────────────────────────────────────────────────

    def discover_feed(
        self,
        type: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if type:
            params["type"] = type
        if limit:
            params["limit"] = limit
        if offset:
            params["offset"] = offset
        return self._get("/api/discover/feed", params=params or None)

    def discover_search(
        self,
        q: str,
        type: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"q": q}
        if type:
            params["type"] = type
        if limit:
            params["limit"] = limit
        return self._get("/api/discover/search", params=params)

    def discover_commerce(
        self,
        q: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if q:
            params["q"] = q
        if limit:
            params["limit"] = limit
        return self._get("/api/discover/business", params=params or None)

    def discover_space_apps(
        self,
        q: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if q:
            params["q"] = q
        if limit:
            params["limit"] = limit
        if offset:
            params["offset"] = offset
        return self._get("/api/discover/space-apps", params=params or None)

    def get_discover_space_app(self, app_key: str) -> dict[str, Any]:
        return self._get(f"/api/discover/space-apps/{app_key}")

    def discover_marketplace_products(
        self,
        q: str | None = None,
        tag: str | None = None,
        category: str | None = None,
        scope: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if q:
            params["q"] = q
        if tag:
            params["tag"] = tag
        if category:
            params["category"] = category
        if scope:
            params["scope"] = scope
        if limit:
            params["limit"] = limit
        if offset:
            params["offset"] = offset
        return self._get("/api/discover/marketplace/products", params=params or None)

    def discover_marketplace_categories(
        self,
        q: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if q:
            params["q"] = q
        if limit:
            params["limit"] = limit
        return self._get("/api/discover/marketplace/categories", params=params or None)

    def discover_business_hub(
        self,
        q: str | None = None,
        limit: int | None = None,
    ) -> dict[str, Any]:
        return self.discover_commerce(q=q, limit=limit)

    # ── Profile Comments ─────────────────────────────────────────────────

    def get_profile_comments(
        self, profile_user_id: str, limit: int | None = None, offset: int | None = None
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {}
        if limit:
            params["limit"] = limit
        if offset:
            params["offset"] = offset
        return self._get(
            f"/api/profile-comments/{profile_user_id}", params=params or None
        )

    def get_profile_comment_stats(self, profile_user_id: str) -> dict[str, Any]:
        return self._get(f"/api/profile-comments/{profile_user_id}/stats")

    def get_comment_replies(
        self, parent_id: str, limit: int | None = None, offset: int | None = None
    ) -> list[dict[str, Any]]:
        params: dict[str, Any] = {}
        if limit:
            params["limit"] = limit
        if offset:
            params["offset"] = offset
        return self._get(
            f"/api/profile-comments/replies/{parent_id}", params=params or None
        )

    def create_profile_comment(
        self,
        profile_user_id: str,
        content: str,
        parent_id: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"profileUserId": profile_user_id, "content": content}
        if parent_id:
            body["parentId"] = parent_id
        return self._post("/api/profile-comments", json=body)

    def delete_profile_comment(self, comment_id: str) -> dict[str, Any]:
        return self._delete(f"/api/profile-comments/{comment_id}")

    def add_profile_comment_reaction(
        self, comment_id: str, emoji: str
    ) -> dict[str, Any]:
        return self._post(
            f"/api/profile-comments/{comment_id}/reactions", json={"emoji": emoji}
        )

    def remove_profile_comment_reaction(
        self, comment_id: str, emoji: str
    ) -> dict[str, Any]:
        return self._delete(
            f"/api/profile-comments/{comment_id}/reactions", json={"emoji": emoji}
        )
