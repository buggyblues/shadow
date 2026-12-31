from __future__ import annotations

from typing import Any
from .transport import AccountTransport, _part
from .models import (
    ShadowNotificationPage,
    ShadowNotificationReceipt,
    HostedAppKind,
    HostedVisibility,
    ReportReason,
    ShadowHostedAppInput,
    ShadowHostedAppRelease,
    ShadowHostedAppPage,
    ShadowCommunityNoteInput,
    ShadowCommunityNote,
    ShadowCommunityPage,
    ShadowNoteReportPage,
)


_APPS = "/api/v1/hosted-apps"
_NOTES = "/api/v1/notes"


def _version(revision: int) -> dict[str, str]:
    if type(revision) is not int or revision < 1:
        raise ValueError("Invalid note revision")
    return {"If-Match": f'"{revision}"'}


def _filters(**fields: Any) -> dict[str, Any]:
    return {key: value for key, value in fields.items() if value is not None}


_NOTIFICATIONS = "/api/v1/notification-center"


class CommunityMethods(AccountTransport):
    def list_hosted_apps(
        self, after: str | None = None, *, kind: HostedAppKind | None = None,
        visibility: HostedVisibility | None = None, limit: int | None = None,
    ) -> ShadowHostedAppPage:
        return self._get(_APPS, params=_filters(after=after, kind=kind, visibility=visibility, limit=limit))

    def create_hosted_app(self, value: ShadowHostedAppInput) -> ShadowHostedAppRelease:
        return self._platform(_APPS, "POST", value)

    def get_hosted_app(self, release_id: str) -> ShadowHostedAppRelease:
        return self._platform(_APPS + "/" + _part(release_id))

    def publish_hosted_app(self, release_id: str) -> ShadowHostedAppRelease:
        """Permit linking. The release stays private until its note is public."""
        return self._platform(_APPS + "/" + _part(release_id) + "/publish", "POST")

    def delete_hosted_app(self, release_id: str) -> None:
        self._platform(_APPS + "/" + _part(release_id), "DELETE")

    def list_playbreak(
        self, cursor: str | None = None, *, limit: int | None = None,
    ) -> ShadowCommunityPage:
        return self._get("/api/v1/playbreak", params=_filters(cursor=cursor, limit=limit))

    def create_note(self, value: ShadowCommunityNoteInput, *, client_id: str | None = None) -> ShadowCommunityNote:
        return self._platform(_NOTES, "POST", {**value, **_filters(clientId=client_id)})

    def get_note(self, note_id: str) -> ShadowCommunityNote:
        return self._platform(_NOTES + "/" + _part(note_id))

    def update_note(self, note_id: str, revision: int, value: ShadowCommunityNoteInput) -> ShadowCommunityNote:
        return self._platform(_NOTES + "/" + _part(note_id), "PATCH", value, _version(revision))

    def publish_note(self, note_id: str, revision: int) -> ShadowCommunityNote:
        return self._platform(_NOTES + "/" + _part(note_id) + "/publish", "POST", headers=_version(revision))

    def unpublish_note(self, note_id: str, revision: int) -> ShadowCommunityNote:
        return self._platform(_NOTES + "/" + _part(note_id) + "/unpublish", "POST", headers=_version(revision))

    def report_note(self, note_id: str, reason: ReportReason, *, detail: str | None = None) -> None:
        self._platform(_NOTES + "/" + _part(note_id) + "/reports", "POST", _filters(reason=reason, detail=detail))

    def list_note_reports(
        self, cursor: str | None = None, *, limit: int | None = None,
    ) -> ShadowNoteReportPage:
        return self._get(_NOTES + "/reports/queue", params=_filters(cursor=cursor, limit=limit))

    def resolve_note_report(self, report_id: str) -> None:
        self._platform(_NOTES + "/reports/" + _part(report_id) + "/resolve", "PUT", {})

    def list_notifications(
        self, cursor: str | None = None, *, limit: int | None = None, unread_only: bool | None = None
    ) -> ShadowNotificationPage:
        params = {"cursor": cursor} if cursor else {}
        if limit is not None:
            params["limit"] = str(limit)
        if unread_only is not None:
            params["unreadOnly"] = "true" if unread_only else "false"
        return self._get(_NOTIFICATIONS, params=params)

    def read_notification(self, notification_id: str) -> ShadowNotificationReceipt:
        return self._platform(_NOTIFICATIONS + "/" + _part(notification_id) + "/read", "PUT", {})

    def read_notifications(self, through: str) -> ShadowNotificationReceipt:
        """Use the session-bound watermark from list_notifications."""
        return self._platform(_NOTIFICATIONS + "/read-all", "PUT", {"through": through})
