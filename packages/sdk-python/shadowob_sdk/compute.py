"""Typed HTTPS client for an independently authorized Ninoid compute project."""
from __future__ import annotations

import base64
import hashlib
import copy
import random
import re
import ssl
import time
from typing import Any, Literal, TypedDict, cast
from urllib.parse import urlsplit

import httpx
import websocket

Runtime = Literal["runc", "systrap"]
Tool = Literal[
    "system.info", "file.list", "file.get", "file.put", "file.remove", "input.read", "report.create",
    "asset.digest", "project.digest", "text.stats", "text.search", "media.thumbnail", "media.preview", "agent.verify"
]


ComputeStorage = Literal[0, 8, 16, 32, 64]
ComputerPreset = Literal["terminal", "development", "desktop", "media", "workspace", "game", "render", "site", "bot", "custom"]


class ComputeRates(TypedDict):
    currency: str
    vcpu: int
    memoryGib: int
    storageGib: int


class ComputeOffer(TypedDict):
    region: str
    version: int
    rates: ComputeRates | None


class ComputePlan(TypedDict):
    tier: Literal["compact", "balanced", "performance"]
    cpu: int
    mem: int
    storageMiB: ComputeStorage
    monthlyMicros: int | None
    free: bool


class ComputeQuote(TypedDict):
    preset: ComputerPreset
    runtime: Runtime
    os: Literal["linux"]
    cpu: int
    mem: int
    storageMiB: ComputeStorage
    offer: ComputeOffer
    monthlyMicros: int | None
    free: bool
    supported: bool
    paused: bool
    remaining: int


ComputePurpose = Literal["documents", "python", "development", "automation", "desktop",
                         "media", "website", "bot", "game", "render"]


PickerTool = Literal["system.info", "file.list", "project.digest"]


class PickerTarget(TypedDict):
    name: str
    runtime: Runtime
    held: bool
    ready: bool
    queue: int


class PickerBinding(TypedDict):
    id: int
    computer: str


class ComputePicker(TypedDict):
    context: str
    tenant: str
    project: str
    tool: PickerTool
    access: str | None
    targets: list[PickerTarget]
    recommended: str | None
    binding: PickerBinding | None


class ComputeBudget(TypedDict):
    """UTC monthly commitment in millionths. A zero ceiling is binding."""
    tenant: str
    project: str | None
    period: str
    version: int
    currency: str | None
    limitMicros: int | None
    committedMicros: int | None
    activeMicros: int | None
    availableMicros: int | None
    unpricedActive: int
    otherCurrencyUnits: int


class _ProjectBudget(TypedDict, total=False):
    projectBudget: ComputeBudget


class ComputeProposal(_ProjectBudget):
    context: str
    proposal: str
    purpose: ComputePurpose
    action: Literal["create", "reuse"]
    computer: str
    os: Literal["linux"]
    preset: ComputerPreset
    runtime: Runtime
    cpu: int
    mem: int
    storageMiB: ComputeStorage
    region: str
    binding: int | None
    generation: int | None
    offerVersion: int | None
    currency: str | None
    monthlyMicros: int | None
    expires: str


class ComputeProvisionReceipt(_ProjectBudget):
    action: Literal["create", "reuse"]
    context: str
    computer: str
    binding: int
    replayed: bool


class RuntimeChoice(TypedDict):
    plans: list[ComputePlan]
    drive: bool
    runtime: Runtime
    free: bool


class ComputerOption(TypedDict):
    preset: ComputerPreset
    cpu: int
    mem: int
    requires: list[str]
    initialFiles: list[str]
    choices: list[RuntimeChoice]


class ComputerCatalog(TypedDict):
    os: Literal["linux"]
    offer: ComputeOffer
    storageMiB: list[ComputeStorage]
    remaining: int
    paused: bool
    items: list[ComputerOption]


class ComputeLimits(TypedDict):
    tenant: str
    machines: int
    active: int
    pending: int
    cpu: int
    mem: int
    monthlyLimit: int


class ComputeTenantRecord(ComputeLimits):
    pool: str
    weight: int
    reservedPending: int
    allowRunc: bool


class ComputeProjectRecord(ComputeLimits):
    project: str


class ComputeNodeRecord(TypedDict):
    node: str
    slots: int


class ComputePolicyDocument(TypedDict):
    version: Literal[1]
    cluster: str
    clusterId: str
    limit: int
    tenants: list[ComputeTenantRecord]
    projects: list[ComputeProjectRecord]
    nodes: list[ComputeNodeRecord]


class ComputePolicyChange(TypedDict):
    op: Literal["cluster.configure", "tenant.put", "project.configure", "node.slots"]
    before: dict[str, Any] | None
    after: dict[str, Any]


class ComputePolicyPlan(TypedDict):
    cluster: str
    clusterId: str
    fingerprint: str
    applied: bool
    changes: list[ComputePolicyChange]


ComputeKind = Literal["computer", "app", "bot"]


class ComputeFleetItem(TypedDict):
    movingTo: str | None
    diskPinned: bool
    kind: ComputeKind
    id: int
    node: str | None
    generation: int
    tenant: str
    project: str
    runtime: Runtime
    state: str
    desired: str
    online: bool
    draining: bool
    busy: bool
    queued: int
    owner_mode: bool
    cpu: int
    mem: int
    touched: str


class ComputerSession(TypedDict):
    path: str
    protocol: str
    ticket: str
    mode: Literal["terminal", "desktop", "ssh"]
    computer: str
    generation: int
    expiresIn: int


HostedKind = Literal["app", "bot"]


class ComputeSnapshot(TypedDict):
    id: str
    name: str
    created: str
    revision: int
    paths: list[str]


class ReleaseOrigin(TypedDict):
    computer: str
    snapshotId: str
    snapshot: str
    revision: int
    entry: str
    paths: list[str]


class ReleaseReceipt(TypedDict):
    kind: HostedKind
    name: str
    version: int
    state: str
    sha256: str
    replayed: bool


class HostedRelease(TypedDict):
    kind: HostedKind
    name: str
    version: int
    state: str
    sha256: str
    ready: bool
    recoverable: bool
    restarts: int
    issue: str | None
    allocation: str
    generation: int
    runtime: Runtime
    cpu: int
    mem: int
    created: str
    switched: str | None
    rolledBackFrom: int | None
    origin: ReleaseOrigin | None


class HostedSummary(HostedRelease):
    activeVersion: int | None
    activeReady: bool


class HostedService(TypedDict):
    name: str
    kind: HostedKind
    version: int
    active: HostedRelease | None
    latest: HostedRelease
    ready: bool


class BotTurn(TypedDict, total=False):
    waitMs: int | None
    runMs: int | None
    id: int
    key: str
    state: str
    version: int
    replayed: bool
    reply: str | None
    issue: str | None


class ComputeEndpoint(TypedDict):
    id: int
    host: str
    name: str
    kind: HostedKind
    allowWrite: bool
    expires: str


class EndpointGrant(TypedDict):
    ok: Literal[True]
    id: int
    expires: str


class AppResponse(TypedDict):
    version: int
    status: int
    data: str
    contentType: str


def _op(kind: HostedKind, action: str) -> str:
    if kind not in ("bot", "app"):
        raise ValueError("Expected app or bot")
    return f"{kind}.{action}"


class ComputePressure(TypedDict):
    uptimeSeconds: int
    dedicatedNodeChannel: bool
    clients: int
    clientLimit: int
    nodeConnections: int
    nodeLimit: int
    droppedClients: int
    droppedNodes: int
    inflight: int
    requestLimit: int
    accepted: int
    replays: int
    backpressure: int
    rejected: int
    unavailable: int
    appResponses: int
    appThrottled: int
    appUncertain: int
    appDeclined: int
    appInflight: int
    appLimit: int


class ComputeClusterStatus(TypedDict):
    offer: ComputeOffer
    pressure: ComputePressure
    oldestQueuedMs: int
    name: str
    paused: bool
    controllerTerm: int
    schedulerTerm: int
    schedulerOnline: bool
    queue_cap: int
    reservedQueue: int
    unusedReservedQueue: int
    nodes: int
    tenants: int
    computers: int
    ready: int
    placed: int
    pending: int
    running: int
    queued: int
    pendingRemoval: int


class ComputeUsageItem(TypedDict):
    kind: ComputeKind
    tenant: str
    project: str
    runtime: Runtime
    total: int
    succeeded: int
    failed: int
    expired: int
    unknown: int
    cancelled: int
    measured: int
    cpu_us: int | None
    peak_bytes: int | None
    service_seconds: float | None
    wait_p95_ms: float | None
    reserved_seconds: float
    allocated_node_seconds: float
    allocated_cost: float | None


class ComputeUsage(TypedDict):
    allocationBasis: Literal["reserved_mcpu"]
    allocatedNodeSeconds: float
    allocatedCost: float | None
    reservedSeconds: float
    busyNodeSeconds: float
    busyNodeCost: float | None
    hourlyPrice: float | None
    items: list[ComputeUsageItem]


class ComputeAsset(TypedDict):
    id: int
    computer: int
    name: str
    bytes: int
    sha256: str
    received: int
    complete: bool
    created: str


ComputeArtifactStatus = Literal["pending", "approved", "rejected", "removed"]


class ComputeArtifactSource(TypedDict):
    id: int
    name: str
    bytes: int
    sha256: str


class ComputeArtifact(TypedDict, total=False):
    id: int
    tenant: str
    project: str
    computer: int
    job: int
    attempt: int
    generation: int
    runtime: Runtime
    image: str
    tool: Literal["media.preview"]
    tool_version: str
    source: ComputeArtifactSource
    sha256: str
    bytes: int
    content_type: Literal["image/jpeg"]
    status: ComputeArtifactStatus
    version: int | None
    created: str
    reviewed: str | None
    reviewer_revision: int | None
    replayed: bool


class ComputeSelection(TypedDict):
    context: str
    binding: int | None
    reason: Literal["automatic","manual","bound","grant"]
    computer: str
    generation: int
    preset: ComputerPreset


class ComputeBinding(TypedDict):
    id: int
    context: str
    computer: str
    preset: ComputerPreset
    state: str
    owner_mode: bool
    created: str


class ComputeTask(TypedDict, total=False):
    selection: ComputeSelection | None
    id: int
    tenant: str
    project: str
    computer: int
    tool: Tool
    request_key: str
    replayed: bool
    state: Literal["queued", "running", "succeeded", "failed", "expired", "cancelled", "unknown"]
    result: Any
    issue: str | None
    waitMs: int
    runMs: int | None
    cpu_us: int | None
    peak_bytes: int | None


class ComputeError(Exception):
    def __init__(self, code: str, status: int, retry_after_ms: int = 0):
        super().__init__(f"Compute request failed ({code})")
        self.code = code
        self.status = status
        self.retry_after_ms = retry_after_ms


def _remaining(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("Client deadline exceeded. The task was not cancelled.")
    return left


class NinoidCompute:
    """Use as a context manager. Tokens are never included in URLs or responses."""
    def __init__(
        self, origin: str, token: str, *, context: ssl.SSLContext | None = None,
        transport: httpx.BaseTransport | None = None
    ) -> None:
        parsed = urlsplit(origin)
        if (parsed.scheme != "https" or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.query or parsed.fragment
                or parsed.path not in ("", "/") or "\\" in origin):
            raise ValueError("HTTPS controller origin required")
        if not re.fullmatch("[a-f0-9]{64}", token):
            raise ValueError("Invalid compute credential")
        self._origin = "https://" + parsed.netloc
        self._context = context or ssl.create_default_context()
        self._client = httpx.Client(
            base_url=origin, verify=self._context, transport=transport,
            follow_redirects=False, trust_env=False, timeout=10
        )
        self._token = token

    def __enter__(self) -> NinoidCompute:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def close(self) -> None:
        self._client.close()
        self._token = ""

    def request(self, op: str, *, timeout: float = 10, **fields: Any) -> dict[str, Any]:
        if "token" in fields:
            raise ValueError("Use constructor credentials")
        fields = {key: value for key, value in fields.items() if value is not None or (op == 'cluster.offer' and key == 'rates')}
        response = self._client.post(
            "/api/compute/v1/request", json={"op": op, **fields},
            headers={"Authorization": "Bearer " + self._token}, timeout=min(10.0, timeout)
        )
        if response.is_redirect:
            raise ComputeError("redirect", response.status_code)
        result = response.json()
        if not response.is_success or "error" in result:
            raise ComputeError(result.get("error", "transport"), response.status_code,
                               result.get("retryAfterMs", 0))
        return result

    def open_session(self, computer: str, mode: Literal["terminal", "desktop", "ssh"], *,
                     rows: int | None = None, columns: int | None = None) -> ComputerSession:
        return cast(ComputerSession, self.request("session.open", computer=computer, mode=mode,
                                                  rows=rows, columns=columns))

    def connect_session(self, computer: str, mode: Literal["terminal", "desktop", "ssh"], *,
                        rows: int | None = None, columns: int | None = None) -> websocket.WebSocket:
        """Return a connected binary stream. The caller owns the socket and must close it."""
        grant = self.open_session(computer, mode, rows=rows, columns=columns)
        if (grant.get("path") != "/api/compute/v1/session" or grant.get("protocol") != "ninoid.session.v1"
                or not re.fullmatch(r"[a-f0-9]{64}", grant.get("ticket", ""))):
            raise ComputeError("invalid_session", 403)
        host = urlsplit(self._origin)
        sock = websocket.create_connection("wss://" + host.netloc + grant["path"], origin=self._origin,
            subprotocols=[grant["protocol"], "ticket." + grant["ticket"]], timeout=10,
            http_no_proxy=[host.hostname], redirect_limit=0, sslopt={"context": self._context})
        if sock.getstatus() != 101 or sock.getsubprotocol() != grant["protocol"]:
            sock.close()
            raise ComputeError("invalid_session", 403)
        return sock

    def save_and_wait(self, computer: str, *, timeout: float = 180) -> dict[str, Any]:
        return self._finish_session(computer, False, timeout)

    def release_and_wait(self, computer: str, *, timeout: float = 180) -> dict[str, Any]:
        return self._finish_session(computer, True, timeout)

    def _finish_session(self, computer: str, release: bool, timeout: float) -> dict[str, Any]:
        end = time.monotonic() + timeout
        state = self.request("computer.release" if release else "session.save",
                             computer=computer, timeout=_remaining(end))
        seq = state["workspace_seq"]
        while True:
            if state["workspace_seq"] != seq:
                raise ComputeError("stale_target", 409)
            if state["issue"] or state["state"] == "failed":
                raise ComputeError(state["issue"] or "failed", 409)
            if (state["state"] == "ready" and state["online"] and
                    (not state["owner_mode"] and state["workspace_state"] == "idle" if release
                     else state["workspace_state"] == "live")):
                return state
            time.sleep(min(.25, _remaining(end)))
            state = self.request("computer.get", computer=computer, timeout=_remaining(end))

    def set_autosave(
        self, computer: str, *, every_seconds: Literal[0, 30, 60, 300, 900], version: int
    ) -> dict[str, Any]:
        return self.request("computer.autosave", computer=computer, everySeconds=every_seconds, version=version)

    def save_session(self, computer: str) -> dict[str, Any]:
        return self.request("session.save", computer=computer)

    def discard_session(self, computer: str, *, confirm: str,
                        expected: dict[str, Any] | None = None) -> dict[str, Any]:
        guard = {} if expected is None else {
            "ifMatch": {key: expected[key] for key in ("id", "generation", "workspace_seq")}
        }
        return self.request("session.discard", computer=computer, confirm=confirm, **guard)

    def create_snapshot(self, computer: str, snapshot: str) -> ComputeSnapshot:
        result = self.request("snapshot.create", computer=computer, snapshot=snapshot)
        return cast(ComputeSnapshot, result["snapshot"])

    def snapshots(self, computer: str) -> list[ComputeSnapshot]:
        return cast(list[ComputeSnapshot], self.request("snapshot.list", computer=computer)["items"])

    def restore_snapshot(self, computer: str, snapshot: ComputeSnapshot, *, confirm: str) -> dict[str, Any]:
        return self.request("snapshot.restore", computer=computer, snapshot=snapshot["name"],
                            snapshotId=snapshot["id"], confirm=confirm)

    def delete_snapshot(self, computer: str, snapshot: ComputeSnapshot, *, confirm: str) -> dict[str, Any]:
        return self.request("snapshot.delete", computer=computer, snapshot=snapshot["name"],
                            snapshotId=snapshot["id"], confirm=confirm)

    def publish(self, kind: HostedKind, name: str, *, computer: str, snapshot_id: str, entry: str,
                version: int, key: str, include: list[str] | None = None, runtime: Runtime | None = None,
                cpu: int | None = None, mem: int | None = None,
                environment: dict[str, str] | None = None) -> ReleaseReceipt:
        """Publish an immutable cloud snapshot. Only the entry and listed files are copied."""
        if kind != "app" and environment is not None:
            raise ValueError("Application environment only")
        return cast(ReleaseReceipt, self.request(_op(kind, "publish"), environment=environment, name=name, entry=entry,
            computer=computer, snapshotId=snapshot_id, include=include, key=key, version=version,
            runtime=runtime, cpu=cpu, mem=mem))

    def deploy(self, kind: HostedKind, name: str, *, entry: str, files: dict[str, str], key: str,
               version: int, runtime: Runtime | None = None, cpu: int | None = None,
               mem: int | None = None, environment: dict[str, str] | None = None) -> ReleaseReceipt:
        if kind != "app" and environment is not None:
            raise ValueError("Application environment only")
        return cast(ReleaseReceipt, self.request(_op(kind, "deploy"), environment=environment, name=name, entry=entry,
            files=files, key=key, version=version, runtime=runtime, cpu=cpu, mem=mem))

    def hosted(self, kind: HostedKind, name: str) -> HostedService:
        return cast(HostedService, self.request(_op(kind, "get"), name=name))

    def list_hosted(self, kind: HostedKind, after: str | None = None) -> list[HostedSummary]:
        return cast(list[HostedSummary], self.request(_op(kind, "list"), after=after)["items"])

    def release_history(self, kind: HostedKind, name: str) -> list[HostedRelease]:
        return cast(list[HostedRelease], self.request(_op(kind, "history"), name=name)["items"])

    def release_logs(self, kind: HostedKind, name: str, version: int | None = None) -> str:
        return str(self.request(_op(kind, "logs"), name=name, version=version)["logs"])

    def rollback(self, kind: HostedKind, name: str, *, version: int, target: int, key: str,
                 environment: dict[str, str] | None = None) -> ReleaseReceipt:
        if kind != "app" and environment is not None:
            raise ValueError("Application environment only")
        return cast(ReleaseReceipt, self.request(_op(kind, "rollback"), name=name, version=version,
                                                 target=target, key=key, environment=environment))

    def stop_hosted(self, kind: HostedKind, name: str, *, version: int, confirm: str) -> None:
        self.request(_op(kind, "stop"), name=name, version=version, confirm=confirm)

    def delete_app(self, name: str, *, version: int, confirm: str) -> None:
        self.request("app.delete", name=name, version=version, confirm=confirm)

    def send_bot(self, name: str, session: str, text: str, *, key: str) -> BotTurn:
        return cast(BotTurn, self.request("bot.send", name=name, session=session, text=text, key=key))

    def bot_receipt(self, name: str, key: str) -> BotTurn:
        return cast(BotTurn, self.request("bot.receipt", name=name, key=key))

    def wait_for_bot(self, name: str, key: str, *, timeout: float = 180) -> BotTurn:
        end = time.monotonic() + timeout
        while True:
            turn = self.request("bot.receipt", name=name, key=key, timeout=_remaining(end))
            if turn["state"] not in ("queued", "running"):
                return cast(BotTurn, turn)
            time.sleep(min(.25, _remaining(end)))

    def wait_for_release(self, kind: HostedKind, name: str, version: int, *,
                         timeout: float = 180) -> HostedRelease:
        end = time.monotonic() + timeout
        while True:
            status = self.request(_op(kind, "logs"), name=name, version=version, timeout=_remaining(end))
            if status["state"] != "candidate":
                status.pop("logs", None)
                return cast(HostedRelease, status)
            time.sleep(min(.25, _remaining(end)))

    def issue_endpoint(self, kind: HostedKind, name: str, host: str, digest: str, *,
                       ttl: int = 86400, allow_write: bool = False) -> EndpointGrant:
        """Use the SHA-256 of a separate random 64-character hex token. Keep that token private."""
        if (kind not in ("app", "bot") or (allow_write and kind != "app")
                or not re.fullmatch("[0-9a-f]{64}",digest) or not 60 <= ttl <= 2592000):
            raise ValueError("Invalid endpoint grant")
        return cast(EndpointGrant, self.request("endpoint.issue", kind=kind, name=name, host=host,
                    digest=digest, ttl=ttl, allowWrite=allow_write))

    def list_endpoints(self) -> list[ComputeEndpoint]:
        return cast(list[ComputeEndpoint], self.request("endpoint.list")["items"])

    def revoke_endpoint(self, grant_id: int) -> None:
        self.request("endpoint.revoke", id=grant_id)

    def endpoint_fetch(self, host: str, name: str, path: str = "/", *, method: str = "GET",
                       data: bytes = b"", content_type: str = "application/octet-stream") -> AppResponse:
        """The client must hold a single-domain credential, separate from its project."""
        return cast(AppResponse, self.request("endpoint.fetch", host=host, name=name, path=path, method=method,
                    data=base64.b64encode(data).decode("ascii"), contentType=content_type))

    def endpoint_event(self, host: str, name: str, session: str, text: str, *, key: str, observe_ms: int = 0) -> BotTurn:
        if not 0 <= observe_ms <= 1500:
            raise ValueError("Invalid observation interval")
        return cast(BotTurn, self.request("endpoint.event", host=host, name=name, session=session, text=text,
                                         key=key, observeMs=observe_ms))

    def app_request(self, name: str, path: str = "/", *, method: str = "GET",
                    data: bytes = b"", content_type: str = "application/octet-stream") -> AppResponse:
        return cast(AppResponse, self.request("app.request", name=name, path=path, method=method,
                    data=base64.b64encode(data).decode("ascii"), contentType=content_type))

    def upload_asset(self, computer: str, asset: str, source: bytes) -> ComputeAsset:
        """Retry an interrupted upload with the same source and name."""
        if not 1 <= len(source) <= 8 * 1024 * 1024:
            raise ValueError("Invalid asset size")
        data = bytes(source)
        checksum = hashlib.sha256(data).hexdigest()
        info = self.request("asset.begin", computer=computer, asset=asset, bytes=len(data), sha256=checksum)
        start = info["received"]
        if (not 0 <= start <= len(data) or (start != len(data) and start % 65536)
                or info["bytes"] != len(data) or info["sha256"] != checksum):
            raise ComputeError("invalid_offset", 409)
        upload = info["id"]
        for offset in range(start, len(data), 65536):
            block = data[offset:offset + 65536]
            ack = self.request("asset.part", computer=computer, asset=asset, upload=upload, offset=offset,
                               sha256=hashlib.sha256(block).hexdigest(), data=base64.b64encode(block).decode())
            if ack["id"] != upload or ack["received"] < offset + len(block):
                raise ComputeError("offset_mismatch", 409)
        result = self.request("asset.finish", computer=computer, asset=asset, upload=upload)
        if not result["complete"] or result["sha256"] != checksum or result["id"] != upload:
            raise ComputeError("checksum_mismatch", 409)
        return cast(ComputeAsset, result)

    def download_asset(self, computer: str, asset: str) -> bytes:
        info = self.request("asset.status", computer=computer, asset=asset)
        if not info["complete"] or not 1 <= info["bytes"] <= 8 * 1024 * 1024:
            raise ComputeError("incomplete", 409)
        data = bytearray()
        for offset in range(0, info["bytes"], 65536):
            part = self.request("asset.read", computer=computer, asset=asset, upload=info["id"], offset=offset)
            raw = base64.b64decode(part["data"], validate=True)
            if (part["offset"] != offset or len(raw) != min(65536, info["bytes"] - offset)
                    or hashlib.sha256(raw).hexdigest() != part["sha256"]):
                raise ComputeError("checksum_mismatch", 409)
            data.extend(raw)
        if hashlib.sha256(data).hexdigest() != info["sha256"]:
            raise ComputeError("checksum_mismatch", 409)
        return bytes(data)

    def artifacts(self, *, status: ComputeArtifactStatus | None = None,
                  after: int = 0) -> list[ComputeArtifact]:
        return self.request("artifact.list", status=status, after=after)["items"]

    def artifact(self, artifact_id: int) -> ComputeArtifact:
        return cast(ComputeArtifact, self.request("artifact.get", id=artifact_id))

    def download_artifact(self, artifact_id: int, sha256: str) -> bytes:
        item = self.request("artifact.read", id=artifact_id, sha256=sha256)
        if (item.get("id") != artifact_id or item.get("sha256") != sha256
                or item.get("content_type") != "image/jpeg" or not 0 < item.get("bytes", 0) <= 98304
                or not isinstance(item.get("data"), str) or len(item["data"]) > 131072):
            raise ComputeError("checksum_mismatch", 409)
        try:
            data = base64.b64decode(item["data"], validate=True)
        except ValueError as exc:
            raise ComputeError("checksum_mismatch", 409) from exc
        if len(data) != item["bytes"] or hashlib.sha256(data).hexdigest() != sha256:
            raise ComputeError("checksum_mismatch", 409)
        return data

    def review_artifact(self, artifact_id: int, sha256: str,
                        decision: Literal["approve", "reject"]) -> ComputeArtifact:
        if decision not in ("approve", "reject"):
            raise ValueError("Unknown decision")
        return cast(ComputeArtifact, self.request("artifact." + decision, id=artifact_id, sha256=sha256))

    def remove_artifact(self, artifact_id: int, sha256: str, *, confirm: int) -> ComputeArtifact:
        if confirm != artifact_id:
            raise ValueError("Confirm the artifact ID")
        return cast(ComputeArtifact, self.request("artifact.remove", id=artifact_id, sha256=sha256, confirm=confirm))

    def whoami(self) -> dict[str, Any]:
        return self.request("whoami")

    def export_policy(self) -> ComputePolicyDocument:
        return cast(ComputePolicyDocument, self.request("policy.export"))

    def plan_policy(self, policy: ComputePolicyDocument) -> ComputePolicyPlan:
        return cast(ComputePolicyPlan, self.request("policy.plan", policy=policy))

    def apply_policy(self, policy: ComputePolicyDocument, *, confirm: str) -> ComputePolicyPlan:
        if not re.fullmatch("[a-f0-9]{64}", confirm):
            raise ValueError("Confirm the reviewed policy fingerprint")
        return cast(ComputePolicyPlan, self.request("policy.apply", policy=policy, confirm=confirm))

    def configure_project(
        self, tenant: str, project: str, *, active: int = 0, pending: int = 0,
        machines: int = 0, cpu: int = 0, mem: int = 0, monthly_limit: int = 0,
    ) -> dict[str, Any]:
        """Replace all project limits. Zero inherits the tenant limit."""
        return self.request("project.configure", tenant=tenant, project=project, active=active,
                            pending=pending, machines=machines, cpu=cpu, mem=mem, monthlyLimit=monthly_limit)

    def set_offer(self, *, region: str, version: int, rates: ComputeRates | None) -> ComputeOffer:
        return cast(ComputeOffer, self.request("cluster.offer", region=region, version=version, rates=rates))

    def cluster_status(self) -> ComputeClusterStatus:
        return cast(ComputeClusterStatus, self.request("cluster.status"))

    def put_tenant(
        self, tenant: str, *, pool: str = "default", weight: int = 1, machines: int = 2,
        active: int = 2, pending: int = 16, reserved_pending: int = 0, cpu: int = 1000,
        mem: int = 288, monthly_limit: int = 0, allow_runc: bool = False,
    ) -> dict[str, Any]:
        """Replace the entire tenant policy, including queue reservations."""
        return self.request("tenant.put", tenant=tenant, pool=pool, weight=weight, machines=machines,
                            active=active, pending=pending, reservedPending=reserved_pending,
                            cpu=cpu, mem=mem, monthlyLimit=monthly_limit, allowRunc=allow_runc)

    def fleet(self, *, tenant: str | None = None, project: str | None = None,
              node: str | None = None, after: int = 0, kind: ComputeKind | None = None) -> list[ComputeFleetItem]:
        return self.request("fleet.list", kind=kind, tenant=tenant, project=project, node=node, after=after)["items"]

    def budget(self, tenant: str | None = None, *, project: str | None = None) -> ComputeBudget:
        """Omit both names to inspect the current project with a project credential."""
        return cast(ComputeBudget, self.request("budget.get", tenant=tenant, project=project))

    def set_budget(self, tenant: str, *, project: str | None = None, version: int, currency: str,
                   limit_micros: int) -> ComputeBudget:
        if type(limit_micros) is not int or not 0 <= limit_micros <= 9_007_199_254_740_991:
            raise ValueError("Invalid monthly limit")
        return cast(ComputeBudget, self.request("budget.set", tenant=tenant, project=project,
                    version=version, currency=currency, limitMicros=limit_micros))

    def clear_budget(self, tenant: str, *, project: str | None = None, version: int,
                     confirm: str) -> ComputeBudget:
        if confirm != (project if project is not None else tenant):
            raise ValueError("Confirm the budget scope")
        return cast(ComputeBudget, self.request("budget.clear", tenant=tenant, project=project,
                    version=version, confirm=confirm))

    def move_idle(self, target: ComputeFleetItem, destination: str, *, confirm: int) -> dict[str, Any]:
        if not target["node"] or not destination or destination == target["node"] or confirm != target["id"]:
            raise ValueError("Confirm the current ID and a different destination node")
        return self.request("fleet.move", node=target["node"], id=target["id"],
                            generation=target["generation"], destination=destination, confirm=confirm)

    def replan_move(self, target: ComputeFleetItem, destination: str, *, confirm: int) -> dict[str, Any]:
        if (target["node"] is not None or target["state"] != "pending" or not target["movingTo"]
                or not destination or destination == target["movingTo"] or confirm != target["id"]):
            raise ValueError("Confirm a detached reservation and a different destination")
        return self.request("fleet.replan", node=target["movingTo"], id=target["id"],
                            generation=target["generation"], destination=destination, confirm=confirm)

    def sleep_idle(self, target: ComputeFleetItem, *, confirm: int) -> dict[str, Any]:
        if not target["node"] or confirm != target["id"]:
            raise ValueError("Confirm the placed computer ID")
        return self.request("fleet.sleep", node=target["node"], id=target["id"],
                            generation=target["generation"], confirm=confirm)

    def usage(self, *, tenant: str | None = None, project: str | None = None,
              hourly_price: str | None = None, kind: ComputeKind | None = None) -> ComputeUsage:
        return cast(ComputeUsage, self.request("usage", kind=kind, tenant=tenant, project=project, hourlyPrice=hourly_price))

    def computers(self, after: int = 0) -> list[dict[str, Any]]:
        return self.request("computer.list", after=after)["items"]

    def plan_computer(self, context: str, purpose: ComputePurpose) -> ComputeProposal:
        """Request a recommendation without creating or reserving a computer."""
        return cast(ComputeProposal, self.request("computer.plan", context=context, purpose=purpose))

    def approve_computer(self, context: str, proposal: str, *, confirm: str, currency: str | None = None,
                         max_monthly_micros: int | None = None,
                         accept_unpriced: bool = False) -> ComputeProvisionReceipt:
        """Approve a reviewed proposal. Reuse needs no price fields."""
        if (currency is None) != (max_monthly_micros is None) or (accept_unpriced and currency is not None):
            raise ValueError("choose one spend decision")
        return cast(ComputeProvisionReceipt, self.request(
            "computer.approve", context=context, proposal=proposal, confirm=confirm,
            currency=currency, maxMonthlyMicros=max_monthly_micros,
            acceptUnpriced=True if accept_unpriced else None))

    def quote(self, runtime: Runtime = "systrap", *, cpu: int | None = None, mem: int | None = None,
              preset: ComputerPreset | None = None, storage_mib: ComputeStorage | None = None,
              region: str | None = None, offer_version: int | None = None) -> ComputeQuote:
        return cast(ComputeQuote, self.request("computer.quote", runtime=runtime, cpu=cpu, mem=mem, preset=preset,
                                              storageMiB=storage_mib, region=region, offerVersion=offer_version))

    def resize(self, computer: str, *, cpu: int, mem: int, storage_mib: ComputeStorage, version: int,
               offer_version: int) -> dict[str, Any]:
        return self.request("computer.resize", computer=computer, cpu=cpu, mem=mem, storageMiB=storage_mib,
                            version=version, offerVersion=offer_version)

    def restart(self, computer: str, generation: int) -> dict[str, Any]:
        return self.request("computer.restart", computer=computer, generation=generation)

    def computer_options(self) -> ComputerCatalog:
        return cast(ComputerCatalog, self.request("computer.options"))

    def create(self, computer: str, runtime: Runtime = "systrap", *, cpu: int | None = None,
               mem: int | None = None, preset: ComputerPreset | None = None,
               storage_mib: ComputeStorage | None = None, region: str | None = None,
               offer_version: int | None = None) -> dict[str, Any]:
        return self.request("computer.create", computer=computer, runtime=runtime, cpu=cpu, mem=mem, preset=preset,
                            storageMiB=storage_mib, region=region, offerVersion=offer_version)

    def computer(self, computer: str, action: Literal["get", "start", "stop", "sleep", "hold", "release"] = "get") -> dict[str, Any]:
        return self.request("computer." + action, computer=computer)

    def ready(self, computer: str, *, timeout: float = 180) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            c = self.request("computer.get", computer=computer, timeout=_remaining(deadline))
            if c["state"] == "ready" and c["online"]:
                return c
            if c["desired"] != "running" or c["state"] == "failed":
                raise ComputeError(c.get("issue") or c["state"], 409)
            time.sleep(min(0.25, _remaining(deadline)))

    def picker(self, context: str, tool: PickerTool) -> ComputePicker:
        return cast(ComputePicker, self.request("computer.picker", context=context, tool=tool))

    def select(self, context: str, tool: Tool, *, computer: str | None = None, preset: ComputerPreset | None = None,
               data: dict[str, Any] | None = None) -> ComputeSelection:
        return cast(ComputeSelection, self.request("computer.select", context=context, tool=tool, computer=computer,
                                                  preset=preset, input=data))

    def bind(self, context: str, tool: Tool, *, computer: str | None = None, preset: ComputerPreset | None = None,
             data: dict[str, Any] | None = None) -> ComputeSelection:
        return cast(ComputeSelection, self.request("computer.bind", context=context, tool=tool, computer=computer,
                                                  preset=preset, input=data))

    def bindings(self, after: int = 0) -> list[ComputeBinding]:
        return self.request("computer.bindings", after=after)["items"]

    def unbind(self, context: str, binding_id: int) -> None:
        self.request("computer.unbind", context=context, id=binding_id)

    def dispatch(self, context: str, tool: Tool, *, key: str, computer: str | None = None,
                 preset: ComputerPreset | None = None, data: dict[str, Any] | None = None,
                 wait_ms: int = 120000, observe_ms: int | None = None, timeout: float = 10) -> ComputeTask:
        return cast(ComputeTask, self.request("task.dispatch", context=context, tool=tool, key=key, input=data or {},
                                              computer=computer, preset=preset, waitMs=wait_ms, observeMs=observe_ms, timeout=timeout))

    def submit(
        self, computer: str, tool: Tool, *, key: str, data: dict[str, Any] | None = None,
        wait_ms: int = 120000, timeout: float = 10
    ) -> ComputeTask:
        return cast(ComputeTask, self.request(
            "task.submit", computer=computer, key=key, tool=tool, input=data or {},
            waitMs=wait_ms, timeout=timeout
        ))

    def cancel(self, task_id: int) -> ComputeTask:
        return cast(ComputeTask, self.request("task.cancel", id=task_id))

    def wait(self, task_id: int, *, timeout: float = 180) -> ComputeTask:
        deadline = time.monotonic() + timeout
        while True:
            task = self.request("task.get", id=task_id, timeout=_remaining(deadline))
            if task["state"] not in ("queued", "running"):
                return cast(ComputeTask, task)
            time.sleep(min(0.25, _remaining(deadline)))

    def run(
        self, computer: str, tool: Tool, *, key: str, data: dict[str, Any] | None = None,
        wait_ms: int = 120000, timeout: float = 180, retries: int = 0
    ) -> ComputeTask:
        """Return terminal state. Retry only explicit temporary rejections, never unknown work."""
        deadline = time.monotonic() + timeout
        payload = copy.deepcopy(data)
        attempt = 0
        while True:
            try:
                task = self.submit(computer, tool, key=key, data=payload, wait_ms=wait_ms,
                                   timeout=_remaining(deadline))
            except ComputeError as error:
                floor = error.retry_after_ms
                if retries <= 0 or not isinstance(floor, int) or not 0 < floor <= 60000:
                    raise
                retries -= 1
                upper = max(floor, min(8000, floor * (1 << min(attempt, 5))))
                attempt += 1
                wait = random.randint(max(floor, upper * 3 // 4), upper + 150)
                time.sleep(min(_remaining(deadline), wait / 1000))
                continue
            if task["state"] not in ("queued", "running"):
                return task
            return self.wait(task["id"], timeout=_remaining(deadline))
