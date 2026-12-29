from __future__ import annotations

import json
from typing import Any
from urllib.parse import quote
from .transport import RestTransport


class ComputeMethods(RestTransport):
    # ── Managed computers and Studio access ─────────────────────────────────

    def create_managed_computer(
        self, idempotency_key: str, *, name: str | None = None, workspace_id: str | None = None,
        template: str | None = None, launch: bool = False, spec: dict[str, int] | None = None,
    ) -> dict[str, Any]:
        if (name is None) == (workspace_id is None):
            raise ValueError("Specify either name or workspace_id")
        payload: dict[str, Any] = {"name": name} if name is not None else {"workspaceId": workspace_id}
        if template is not None:
            if workspace_id is not None:
                raise ValueError("Cannot seed an existing workspace")
            payload["template"] = template
        if launch:
            payload["launch"] = True
        if spec is not None:
            if not launch:
                raise ValueError("Spec requires launch")
            payload["spec"] = spec
        return self._request(
            "POST", "/api/cloud/computers", json=payload,
            headers={"Idempotency-Key": idempotency_key},
        )

    def provision_computer_runtime(
        self, computer_id: str, spec: dict[str, int] | None = None,
    ) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/runtime",
            json={"spec": spec} if spec is not None else {},
        )

    def list_application_grants(self, computer_id: str) -> dict[str, Any]:
        return self._get(f"/api/cloud/computers/{quote(computer_id, safe='')}/applications")

    def approve_application_grant(self, computer_id: str, challenge: str) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/applications",
            json={"challenge": challenge},
        )

    def revoke_application_grant(self, computer_id: str, grant_id: str) -> dict[str, Any]:
        return self._request(
            "DELETE", f"/api/cloud/computers/{quote(computer_id, safe='')}/applications/{quote(grant_id, safe='')}",
        )

    def _application_request(
        self, secret: str, method: str, path: str, **kwargs: Any,
    ) -> dict[str, Any]:
        return self._request(
            method, f"/api/cloud/applications/{path}",
            headers={"Authorization": f"Bearer application_{secret}"}, follow_redirects=False, **kwargs,
        )

    def get_application_session(self, secret: str) -> dict[str, Any]:
        return self._application_request(secret, "GET", "session")

    def disconnect_application(self, secret: str) -> dict[str, Any]:
        return self._application_request(secret, "DELETE", "session")

    def send_application_turn(
        self, secret: str, client_id: str, text: str, revision: int,
    ) -> dict[str, Any]:
        return self._application_request(
            secret, "POST", "turns", json={"clientId": client_id, "text": text, "revision": revision},
        )

    def cancel_application_turn(self, secret: str, turn_id: str) -> dict[str, Any]:
        return self._application_request(secret, "POST", f"turns/{quote(turn_id, safe='')}/cancel", json={})

    def list_project_rooms(self) -> dict[str, Any]:
        return self._get("/api/cloud/computers/rooms")

    def list_project_triggers(self, computer_id: str) -> dict[str, Any]:
        return self._get(f"/api/cloud/computers/{quote(computer_id, safe='')}/triggers")

    def create_project_trigger(self, computer_id: str, data: dict[str, Any]) -> dict[str, Any]:
        return self._post(f"/api/cloud/computers/{quote(computer_id, safe='')}/triggers", json=data)

    def change_project_trigger(
        self, computer_id: str, trigger_id: str, version: int, action: str,
    ) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/triggers/{quote(trigger_id, safe='')}",
            json={"version": version, "action": action},
        )

    def delegate_project_message(
        self, computer_id: str, trigger_id: str, message_id: str, text: str,
    ) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/triggers/{quote(trigger_id, safe='')}/messages",
            json={"messageId": message_id, "text": text},
        )

    def fire_project_webhook(self, trigger_id: str, secret: str, event_id: str) -> dict[str, Any]:
        return self._request(
            "POST", f"/api/cloud/events/{quote(trigger_id, safe='')}", json={},
            headers={"Authorization": f"Bearer {secret}", "Idempotency-Key": event_id},
        )

    def enable_project_agent(self, computer_id: str, revision: int) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/agent",
            json={"revision": revision},
        )

    def send_project_turn(
        self, computer_id: str, client_id: str, text: str, revision: int,
    ) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/turns",
            json={"revision": revision, "clientId": client_id, "text": text},
        )

    def list_project_turns(self, computer_id: str, before: str | None = None) -> dict[str, Any]:
        return self._get(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/turns",
            params={"before": before} if before else None,
        )

    def cancel_project_turn(self, computer_id: str, turn_id: str) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/turns/{quote(turn_id, safe='')}/cancel",
            json={},
        )

    def control_computer_agent(
        self, computer_id: str, generation: int, action: str, *, spec: dict[str, int] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"generation": generation, "action": action}
        if spec is not None:
            payload["spec"] = spec
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/agent/actions", json=payload
        )

    def control_managed_computer(
        self,
        computer_id: str,
        generation: int,
        action: str,
        *,
        spec: dict[str, int] | None = None,
        delete_drive: bool = False,
    ) -> dict[str, Any]:
        """Only set delete_drive after confirming loss of the development drive."""
        payload: dict[str, Any] = {"action": action, "generation": generation}
        if delete_drive is not False:
            if delete_drive is not True or action != "destroy":
                raise ValueError("delete_drive requires explicit confirmation of destroy")
            payload["deleteDrive"] = True
        if spec is not None:
            payload["spec"] = spec
        return self._post(
            f"/api/cloud/computers/{quote(computer_id, safe='')}/actions", json=payload
        )
