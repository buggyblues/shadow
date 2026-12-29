"""Shared workspace, execution and hosting operations for both HTTP clients."""

from __future__ import annotations

from typing import Any, BinaryIO, Iterator, cast
from urllib.parse import quote

import httpx

from .errors import require_success

from .types import (
    ShadowApplicationLaunch, ShadowApplicationLogs, ShadowApplicationPage, ShadowApplicationReceipt, ShadowComputerApplication,
    ShadowComputerControl, ShadowComputerControlPage, ShadowSandboxJob,
)


class CloudOperations:
    _http: httpx.Client

    def _cloud_part(self, value: str) -> str:
        if not value or value in (".", ".."):
            raise ValueError("Invalid route segment")
        return quote(value, safe="")

    def _request(self, method: str, path: str, **kwargs: Any) -> Any:
        resp = self._http.request(method, path, **kwargs)
        require_success(resp)
        if resp.status_code == 204 or not resp.content:
            return None
        return resp.json()

    def _get(self, path: str, *, params: dict[str, Any] | None = None) -> Any:
        return self._request("GET", path, params=params)

    def _post(self, path: str, json: Any = None) -> Any:
        return self._request("POST", path, json=json)

    def _patch(self, path: str, json: Any = None) -> Any:
        return self._request("PATCH", path, json=json)

    def _put(self, path: str, json: Any = None) -> Any:
        return self._request("PUT", path, json=json)

    def _delete(self, path: str, json: Any = None) -> Any:
        return self._request("DELETE", path, json=json)

    def _cloud_page(self, path: str, cursor: str | int | None, limit: int) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": limit}
        if cursor is not None:
            params["cursor"] = cursor
        return self._get(path, params=params)

    def _cloud_all(self, path: str, field: str) -> dict[str, Any]:
        page = self._cloud_page(path, None, 100)
        if not isinstance(page, dict):
            raise ValueError("CLOUD_PAGE_INVALID")
        result = {k: v for k, v in page.items() if k != "next"}
        rows: list[Any] = []
        result[field] = rows
        visited: set[int | str] = set()
        previous_revision = float("inf")
        while True:
            items = page.get(field) if isinstance(page, dict) else None
            if not isinstance(items, list) or len(items) > 100:
                raise ValueError("CLOUD_PAGE_INVALID")
            rows.extend(items)
            if "next" not in page:
                raise ValueError("CLOUD_CURSOR_INVALID")
            cursor = page["next"]
            if cursor is None:
                return result
            if field == "revisions":
                if type(cursor) is not int or not 0 < cursor < previous_revision:
                    raise ValueError("CLOUD_CURSOR_INVALID")
                previous_revision = cursor
            elif not isinstance(cursor, str) or not cursor.strip():
                raise ValueError("CLOUD_CURSOR_INVALID")
            if not items or cursor in visited:
                raise ValueError("CLOUD_CURSOR_INVALID")
            visited.add(cursor)
            page = self._cloud_page(path, cursor, 100)

    def get_computer_control_page(
        self, *, cursor: str | None = None, limit: int = 30
    ) -> ShadowComputerControlPage:
        return cast(ShadowComputerControlPage, self._cloud_page("/api/cloud/computers", cursor, limit))

    def get_computer_control(self) -> ShadowComputerControl:
        return cast(ShadowComputerControl, self._cloud_all("/api/cloud/computers", "computers"))

    def list_computer_applications(
        self, *, computer_id: str | None = None, q: str = "", state: str = "all",
        offset: int = 0, limit: int = 8,
    ) -> ShadowApplicationPage:
        params: dict[str, Any] = {"q": q, "state": state, "offset": offset, "limit": limit}
        if computer_id is not None:
            params["computerId"] = computer_id
        return cast(ShadowApplicationPage, self._get("/api/cloud/computers/apps", params=params))

    def get_computer_application(self, app_id: str) -> ShadowComputerApplication:
        path = "/api/cloud/computers/apps/" + self._cloud_part(app_id)
        return cast(ShadowComputerApplication, self._get(path))

    def get_application_projects(self, computer_id: str, *, q: str = "") -> list[dict[str, str]]:
        path = "/api/cloud/computers/apps/projects/" + self._cloud_part(computer_id)
        return cast(list[dict[str, str]], self._get(path, params={"q": q} if q else None)["items"])

    def get_application_logs(self, app_id: str) -> ShadowApplicationLogs:
        path = "/api/cloud/computers/apps/" + self._cloud_part(app_id) + "/logs"
        return cast(ShadowApplicationLogs, self._get(path))

    def application_launch_path(self, app_id: str) -> str:
        return "/api/cloud/computers/apps/" + self._cloud_part(app_id) + "/open"

    def begin_application_visit(self, app_id: str) -> ShadowApplicationLaunch:
        """Keep the one-use ticket in memory and POST it to the isolated app origin."""
        return cast(ShadowApplicationLaunch, self._post(self.application_launch_path(app_id), {}))

    def create_computer_application(
        self, computer_id: str, *, name: str, request_id: str, revision: int, entry: str,
        include: list[str] | None = None, access: dict[str, Any] | None = None,
        env: dict[str, str | None] | None = None,
    ) -> ShadowApplicationReceipt:
        data: dict[str, Any] = {"computerId": computer_id, "name": name, "entry": entry,
                                "revision": revision, "requestId": request_id, "include": include or []}
        if access is not None:
            data["access"] = access
        if env is not None:
            data["env"] = env
        return cast(ShadowApplicationReceipt, self._post("/api/cloud/computers/apps", data))

    def change_computer_application(
        self, app_id: str, *, request_id: str, generation: int, action: str, **options: Any,
    ) -> ShadowApplicationReceipt:
        data = {**options, "requestId": request_id, "generation": generation, "action": action}
        path = "/api/cloud/computers/apps/" + self._cloud_part(app_id)
        return cast(ShadowApplicationReceipt, self._post(path, data))

    def publish_computer_app(
        self, computer_id: str, generation: int, revision: int, entry: str = "auto",
        env: dict[str, str | None] | None = None,
    ) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app",
            json={"generation": generation, "revision": revision, "entry": entry, **({"env": env} if env is not None else {})},
        )

    def bind_computer_domain(self, computer_id: str, generation: int, domain: str) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app/domain",
            json={"generation": generation, "domain": domain},
        )

    def verify_computer_domain(self, computer_id: str, generation: int, domain: str) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app/domain",
            json={"generation": generation, "domain": domain},
        )

    def remove_computer_domain(self, computer_id: str, generation: int, domain: str) -> dict[str, Any]:
        return self._delete(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app/domain",
            json={"generation": generation, "domain": domain},
        )

    def get_computer_app_logs(self, computer_id: str) -> dict[str, Any]:
        return self._get(f"/api/cloud/computers/{self._cloud_part(computer_id)}/app/logs")

    def rollback_computer_app(
        self, computer_id: str, generation: int, rollback_to: int
    ) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app",
            json={"generation": generation, "rollbackTo": rollback_to},
        )

    def unpublish_computer_app(self, computer_id: str, generation: int) -> dict[str, Any]:
        return self._delete(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/app",
            json={"generation": generation},
        )

    def create_computer_access(
        self, computer_id: str, mode: str, *, port: int | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"mode": mode}
        if port is not None:
            payload["port"] = port
        return self._post(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/access", json=payload
        )

    def provision_computer_hosting(
        self, computer_id: str, revision: int, release_id: str
    ) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/computers/{self._cloud_part(computer_id)}/hosting",
            json={"revision": revision, "releaseId": release_id},
        )

    def list_harness_releases(self) -> list[dict[str, Any]]:
        return self._get("/api/cloud/hostings/releases")

    def list_hostings(self) -> list[dict[str, Any]]:
        return self._cloud_all("/api/cloud/hostings", "items")["items"]

    def list_hostings_page(
        self, *, cursor: str | None = None, limit: int = 30
    ) -> dict[str, Any]:
        return self._cloud_page("/api/cloud/hostings", cursor, limit)

    def get_hosting_page(
        self, hosting_id: str, *, cursor: int | None = None, limit: int = 30
    ) -> dict[str, Any]:
        return self._cloud_page(f"/api/cloud/hostings/{self._cloud_part(hosting_id)}", cursor, limit)

    def get_hosting(self, hosting_id: str) -> dict[str, Any]:
        return self._cloud_all(f"/api/cloud/hostings/{self._cloud_part(hosting_id)}", "revisions")

    def _hosting_mutation(
        self, path: str, payload: dict[str, Any], key: str
    ) -> dict[str, Any]:
        return self._request(
            "POST", "/api/cloud/hostings" + path, json=payload,
            headers={"Idempotency-Key": key},
        )

    def create_hosting(self, name: str, release_id: str, idempotency_key: str) -> dict[str, Any]:
        return self._hosting_mutation("", {"name": name, "releaseId": release_id}, idempotency_key)

    def publish_hosting_revision(
        self, hosting_id: str, generation: int, release_id: str, idempotency_key: str
    ) -> dict[str, Any]:
        return self._hosting_mutation(
            f"/{self._cloud_part(hosting_id)}/revisions",
            {"generation": generation, "releaseId": release_id}, idempotency_key,
        )

    def control_hosting(
        self, hosting_id: str, generation: int, action: str, idempotency_key: str,
        *, revision: int | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"generation": generation, "action": action}
        if revision is not None:
            payload["revision"] = revision
        return self._hosting_mutation(
            f"/{self._cloud_part(hosting_id)}/actions", payload, idempotency_key
        )

    def get_sandbox_usage(self) -> dict[str, int]:
        return self._get("/api/cloud/sandbox-workspaces/quota/usage")

    def _sandbox_file_url(self, workspace_id: str) -> str:
        return f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}/file"

    def upload_sandbox_file(
        self, workspace_id: str, revision: int, path: str, content: bytes | BinaryIO
    ) -> dict[str, Any]:
        return self._request(
            "PUT", self._sandbox_file_url(workspace_id),
            params={"revision": revision, "path": path},
            content=content if isinstance(content, bytes) else iter(lambda: content.read(65536), b""),
            headers={"Content-Type": "application/octet-stream"},
        )

    def download_sandbox_file(self, workspace_id: str, revision: int, path: str) -> Iterator[bytes]:
        with self._http.stream(
            "GET", self._sandbox_file_url(workspace_id), params={"revision": revision, "path": path}
        ) as response:
            require_success(response)
            yield from response.iter_bytes()

    def delete_sandbox_file(self, workspace_id: str, revision: int, path: str) -> dict[str, Any]:
        return self._request("DELETE", self._sandbox_file_url(workspace_id),
                             params={"revision": revision, "path": path})

    def create_sandbox_workspace(
        self, name: str, files: list[dict[str, str]] | None = None
    ) -> dict[str, Any]:
        return self._post("/api/cloud/sandbox-workspaces", json={"name": name, "files": files or []})

    def list_sandbox_workspaces(self) -> list[dict[str, Any]]:
        return self._cloud_all("/api/cloud/sandbox-workspaces", "items")["items"]

    def list_sandbox_workspaces_page(
        self, *, cursor: str | None = None, limit: int = 30
    ) -> dict[str, Any]:
        return self._cloud_page("/api/cloud/sandbox-workspaces", cursor, limit)

    def list_sandbox_history(self, workspace_id: str, before: int | None = None) -> dict[str, Any]:
        return self._get(
            f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}/history",
            params={"before": before} if before is not None else {},
        )

    def restore_sandbox_workspace(self, workspace_id: str, revision: int, from_revision: int) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}/restore",
            json={"revision": revision, "from": from_revision},
        )

    def change_sandbox_paths(
        self, workspace_id: str, revision: int, change: dict[str, Any]
    ) -> dict[str, Any]:
        return self._post(
            f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}/paths",
            json={"revision": revision, "change": change},
        )

    def get_sandbox_workspace(self, workspace_id: str, revision: int | None = None) -> dict[str, Any]:
        return self._get(
            f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}",
            params={"revision": revision} if revision is not None else None,
        )

    def replace_sandbox_workspace(
        self, workspace_id: str, revision: int, files: list[dict[str, str]]
    ) -> dict[str, Any]:
        return self._put(
            f"/api/cloud/sandbox-workspaces/{self._cloud_part(workspace_id)}",
            json={"revision": revision, "files": files},
        )

    def submit_sandbox_job(
        self, *, task: str, input: str, idempotency_key: str, timeout_seconds: int = 30,
        files: list[dict[str, str]] | None = None, outputs: list[str] | None = None,
        workspace: dict[str, Any] | None = None,
    ) -> ShadowSandboxJob:
        payload: dict[str, Any] = {"task": task, "input": input, "timeoutSeconds": timeout_seconds}
        if files is not None:
            payload["files"] = files
        if outputs is not None:
            payload["outputs"] = outputs
        if workspace is not None:
            payload["workspace"] = workspace
        return self._request(
            "POST",
            "/api/cloud/sandbox-jobs",
            headers={"Idempotency-Key": idempotency_key},
            json=payload,
        )

    def get_sandbox_job(self, job_id: str) -> ShadowSandboxJob:
        """Check writeStatus separately. Logs and outputs return 410 from artifactExpiresAt onwards."""
        return self._get(f"/api/cloud/sandbox-jobs/{self._cloud_part(job_id)}")

    def cancel_sandbox_job(self, job_id: str) -> ShadowSandboxJob:
        return self._post(f"/api/cloud/sandbox-jobs/{self._cloud_part(job_id)}/cancel")

    def get_sandbox_job_logs(self, job_id: str) -> dict[str, Any]:
        return self._get(f"/api/cloud/sandbox-jobs/{self._cloud_part(job_id)}/logs")

    def get_sandbox_job_artifact(self, job_id: str) -> dict[str, Any]:
        return self._get(f"/api/cloud/sandbox-jobs/{self._cloud_part(job_id)}/artifact")
