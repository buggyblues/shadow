from __future__ import annotations

from ..errors import require_success

from .attachments import AttachmentBody
from typing import (
    Any,
    BinaryIO,
    Iterator,
)
from urllib.parse import quote, urlencode
from ..canvas_presence import (
    CanvasPresenceInput,
    CanvasPresenceResponse,
    _presence_request,
    _presence_response,
)
from .transport import AccountTransport, _part
from .models import (
    ShadowProjectMembers,
    ShadowProjectChannel,
    ShadowProjectChannels,
    ShadowProjectChannelChanges,
    ShadowProjectReference,
    ShadowProjectEmoji,
    ShadowProjectChannelMessage,
    ShadowProjectMessagePage,
    ShadowProjectDirectory,
)


_PROJECTS = "/api/v1/project-services"
def _project(key: str) -> str:
    return f"{_PROJECTS}/{_part(key)}"


def _channel(project_id: str, channel_id: str) -> str:
    return f"{_project(project_id)}/channels/{_part(channel_id)}"


def _message(project_id: str, channel_id: str, message_id: str) -> str:
    return f"{_channel(project_id, channel_id)}/messages/{_part(message_id)}"


def _message_body(
    client_id: str, content: str | None, reply_to_id: str | None,
    reference: ShadowProjectReference | None, mention_user_ids: list[str] | None,
) -> dict[str, Any]:
    fields = {
        "clientId": client_id, "content": content, "replyToId": reply_to_id,
        "reference": reference, "mentionUserIds": mention_user_ids,
    }
    return {key: value for key, value in fields.items() if value is not None}


class ProjectsMethods(AccountTransport):
    def list_project_services(self, after: str | None = None, *, q: str | None = None,
                              selected: str | None = None, limit: int | None = None) -> ShadowProjectDirectory:
        params = {k: v for k, v in (("after", after), ("q", q), ("selected", selected)) if v}
        if limit is not None:
            params["limit"] = str(limit)
        return self._platform(_PROJECTS + ("?" + urlencode(params) if params else ""))

    def associate_computer(self, project_id: str, computer_id: str | None) -> dict[str, str | None]:
        return self._platform(_project(project_id) + "/computer", "PUT", {"computerId": computer_id})

    def list_project_members(
        self, project_id: str, *, after: str | None = None, limit: int | None = None
    ) -> ShadowProjectMembers:
        params = {"after": after} if after else {}
        if limit is not None:
            params["limit"] = str(limit)
        return self._get(_project(project_id) + "/members", params=params)

    def project_capabilities(self, project_id: str) -> dict[str, Any]:
        return self._platform(_project(project_id) + "/capabilities")

    def project_preferences(self, project_id: str) -> dict[str, Any]:
        return self._platform(_project(project_id) + "/preferences")

    def read_all_project_channels(self, project_id: str) -> dict[str, Any]:
        return self._platform(_project(project_id) + "/channels" + "/read-all", "PUT", {})

    def mute_project_channel(self, project_id: str, channel_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/mute", "PUT", data)

    def bookmark_project_message(self, project_id: str, channel_id: str, message_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/bookmark", "PUT", data)

    def project_reactors(self, project_id: str, channel_id: str, message_id: str, emoji: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/reactions/" + quote(emoji, safe=""))

    def create_project_poll(self, project_id: str, channel_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/polls", "POST", data)

    def project_poll(self, project_id: str, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/poll")

    def update_project_poll(self, project_id: str, channel_id: str, message_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/poll", "PUT", data)

    def project_voice(self, project_id: str, channel_id: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/voice", "POST", {})

    def project_transcript(self, project_id: str, channel_id: str, message_id: str, attachment_id: str) -> dict[str, str]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/attachments/" + quote(attachment_id, safe="") + "/transcript", "POST", {})

    def project_interaction(self, project_id: str, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/interactive-state")

    def submit_project_interaction(self, project_id: str, channel_id: str, message_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/interactive-state", "POST", data)

    def project_agent_state(self, project_id: str, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/agent")

    def start_project_agent(self, project_id: str, channel_id: str, message_id: str) -> dict[str, Any]:
        return self._platform(_channel(project_id, channel_id) + "/messages/" + quote(message_id, safe="") + "/agent", "POST", {})

    def list_project_channels(self, project_id: str) -> ShadowProjectChannels:
        return self._platform(_project(project_id) + "/channels")

    def create_project_channel(
        self, project_id: str, name: str, *, topic: str | None = None
    ) -> ShadowProjectChannel:
        body = {"name": name}
        if topic is not None:
            body["topic"] = topic
        return self._platform(_project(project_id) + "/channels", "POST", body)

    def update_project_channel(
        self, project_id: str, channel_id: str, changes: ShadowProjectChannelChanges
    ) -> ShadowProjectChannel:
        return self._platform(_channel(project_id, channel_id), "PATCH", changes)

    def archive_project_channel(self, project_id: str, channel_id: str) -> dict[str, bool]:
        return self._platform(_channel(project_id, channel_id), "DELETE")

    def project_channel_messages(
        self, project_id: str, channel_id: str, *, before: str | None = None,
        after: str | None = None, around: str | None = None,
        q: str | None = None, pinned: bool = False, thread: str | None = None,
    ) -> ShadowProjectMessagePage:
        params = {k: v for k, v in (("before", before), ("after", after), ("around", around)) if v}
        if len(params) > 1:
            raise ValueError("Choose one of before, after or around")
        if q is not None:
            q = q.strip()
            if not 1 <= len(q) <= 128:
                raise ValueError("Project message search requires 1 to 128 characters")
        filters = sum(bool(value) for value in (q, pinned, thread))
        if filters > 1 or (filters and around):
            raise ValueError("Choose one of q, pinned or thread and omit around")
        if q:
            params["q"] = q
        if pinned:
            params["pinned"] = "true"
        if thread:
            params["thread"] = thread
        return self._get(_channel(project_id, channel_id) + "/messages", params=params)

    def send_project_channel_message(
        self, project_id: str, channel_id: str, client_id: str, content: str,
        *, reply_to_id: str | None = None, reference: ShadowProjectReference | None = None,
        mention_user_ids: list[str] | None = None,
    ) -> ShadowProjectChannelMessage:
        body = _message_body(client_id, content, reply_to_id, reference, mention_user_ids)
        return self._platform(_channel(project_id, channel_id) + "/messages", "POST", body)

    def send_project_channel_attachment(
        self, project_id: str, channel_id: str, client_id: str, filename: str,
        file: bytes | BinaryIO, *, content_type: str = "application/octet-stream",
        content: str | None = None, reply_to_id: str | None = None,
        reference: ShadowProjectReference | None = None, mention_user_ids: list[str] | None = None,
    ) -> ShadowProjectChannelMessage:
        body = _message_body(client_id, content, reply_to_id, reference, mention_user_ids)
        return self._platform(
            _channel(project_id, channel_id) + "/messages/attachments",
            "POST", AttachmentBody(body, filename, file, content_type),
        )

    def download_project_channel_attachment(
        self, project_id: str, channel_id: str, message_id: str, attachment_id: str,
    ) -> Iterator[bytes]:
        path = _message(project_id, channel_id, message_id) + "/attachments/" + _part(attachment_id)
        with self._http.stream("GET", path) as response:
            require_success(response)
            yield from response.iter_bytes()

    def pin_project_channel_message(
        self, project_id: str, channel_id: str, message_id: str,
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id) + "/pin", "PUT")

    def unpin_project_channel_message(
        self, project_id: str, channel_id: str, message_id: str,
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id) + "/pin", "DELETE")

    def edit_project_channel_message(
        self, project_id: str, channel_id: str, message_id: str, content: str, revision: int
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id), "PATCH", {
            "content": content, "revision": revision
        })

    def delete_project_channel_message(
        self, project_id: str, channel_id: str, message_id: str
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id), "DELETE")

    def add_project_channel_reaction(
        self, project_id: str, channel_id: str, message_id: str, emoji: ShadowProjectEmoji
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id) + "/reactions/" + _part(emoji), "PUT")

    def remove_project_channel_reaction(
        self, project_id: str, channel_id: str, message_id: str, emoji: ShadowProjectEmoji
    ) -> ShadowProjectChannelMessage:
        return self._platform(_message(project_id, channel_id, message_id) + "/reactions/" + _part(emoji), "DELETE")

    def read_project_channel_messages(
        self, project_id: str, channel_id: str, through: str
    ) -> dict[str, int]:
        return self._platform(_channel(project_id, channel_id) + "/read", "PUT", {"through": through})

    def list_studio_projects(self) -> list[dict[str, Any]]:
        return self._platform("/api/v1/studio/projects")

    def create_studio_project(self, fields: dict[str, Any]) -> dict[str, Any]:
        return self._platform("/api/v1/studio/projects", "POST", fields)

    def templates(self) -> dict[str, Any]:
        return self._platform("/api/v1/studio/project-templates")

    def catalog(self) -> dict[str, Any]:
        return self._platform("/api/v1/workbench/catalog")

    def project_skills(self, project_id: str) -> dict[str, Any]:
        return self._platform("/api/v1/studio/projects/" + _part(project_id) + "/kernel/skills")

    def exchange_canvas_presence(self, share_id: str, data: CanvasPresenceInput) -> CanvasPresenceResponse:
        """Exchange HTTP state with a page using this client's first-party cookie jar."""
        path, body = _presence_request(share_id, data)
        return _presence_response(self._platform(path, "POST", body))
