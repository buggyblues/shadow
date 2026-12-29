from __future__ import annotations

import re
from typing import Any, get_args
from ..types import ShadowStudioComputerAccess
from .transport import AccountTransport, _part
from .models import (
    ShadowPrivateHomeReceipt,
    ShadowPrivateHome,
    ShadowPrivateHomeChange,
    ShadowNativeHostingTargets,
    ShadowNativeHostedBotInput,
    ShadowNativeReauthorization,
    ShadowNativeHostedBot,
    ShadowNativeBotState,
    ShadowNativeBotChange,
    ShadowNativeBotReceipt,
)


_UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)


def _native_hosting_targets(project_id: str) -> str:
    if not isinstance(project_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", project_id):
        raise ValueError("Invalid route segment")
    return f"/api/v1/studio/projects/{_part(project_id)}/native/hosting-targets"


def _private_home_route(computer_id: str) -> str:
    if not isinstance(computer_id, str) or not _UUID.fullmatch(computer_id):
        raise ValueError("Invalid computer")
    return "/api/cloud/computers/" + computer_id + "/private-home"


def _native_bot_route(project_id: str, computer_id: str, bot_id: str) -> str:
    if (
        not isinstance(project_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,120}", project_id)
        or not isinstance(computer_id, str) or not _UUID.fullmatch(computer_id)
        or not isinstance(bot_id, str) or not re.fullmatch(r"agent-[a-f0-9]{32}", bot_id)
    ):
        raise ValueError("Invalid Studio Bot placement")
    return f"/api/cloud/computers/{computer_id}/studio-bots/{project_id}/{bot_id}"


def _check_native_change(data: ShadowNativeBotChange) -> None:
    def valid(value: object) -> bool:
        return type(value) is int and 0 < value <= 2_147_483_646

    intent = data.get("intent")
    if not isinstance(intent, str) or not _UUID.fullmatch(intent) or not valid(data.get("generation")):
        raise ValueError("Invalid Bot change")
    action = data.get("action")
    extra = set(data).difference({"intent", "generation", "action"})
    if action in ("drain", "start") and not extra:
        return
    if action == "publish" and extra == {"releaseId"}:
        release = data.get("releaseId")
        if isinstance(release, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}", release):
            return
    if action == "rollback" and extra == {"revision"} and valid(data.get("revision")):
        return
    raise ValueError("Invalid Bot action")


class HostingMethods(AccountTransport):
    def get_private_home(self, computer_id: str) -> ShadowPrivateHome:
        return self._platform(_private_home_route(computer_id))

    def change_private_home(
        self, computer_id: str, data: ShadowPrivateHomeChange
    ) -> ShadowPrivateHomeReceipt:
        """Owner only. Power off first. Forget deletes the checkpoint and disables saves."""
        generation = data.get("generation")
        if (set(data) != {"generation", "action"} or data.get("action") not in ("retain", "forget")
                or type(generation) is not int or not 1 <= generation <= 2_147_483_646):
            raise ValueError("Invalid private home change")
        return self._platform(_private_home_route(computer_id), "PUT", dict(data))

    def list_native_hosting_targets(self, project_id: str) -> ShadowNativeHostingTargets:
        return self._platform(_native_hosting_targets(project_id))

    def create_native_hosted_bot(
        self, project_id: str, data: ShadowNativeHostedBotInput
    ) -> ShadowNativeHostedBot:
        """Reuse the same intent and target revision when retrying a creation."""
        intent, computer_id = data.get("intent"), data.get("computerId")
        if not all(isinstance(value, str) and _UUID.fullmatch(value) for value in (intent, computer_id)):
            raise ValueError("Expected UUIDs for intent and computerId")
        revision = data.get("revision")
        if type(revision) is not int or not 1 <= revision <= 2_147_483_647:
            raise ValueError("Invalid target revision")
        if not isinstance(data.get("profile"), str) or not re.fullmatch(r"[a-f0-9]{64}", data["profile"]):
            raise ValueError("Invalid hosting profile")
        if "computerAccess" in data and data["computerAccess"] not in get_args(ShadowStudioComputerAccess):
            raise ValueError("Invalid computer access mode")
        bot = data.get("bot")
        if (
            not isinstance(bot, dict)
            or not isinstance(bot.get("name"), str)
            or not bot["name"].strip()
            or len(bot["name"].encode("utf-16-le")) > 100
            or not isinstance(bot.get("body"), str)
            or not bot["body"].strip()
        ):
            raise ValueError("Expected a Bot name and body")
        return self._platform(
            _native_hosting_targets(project_id),
            "POST",
            {
                "intent": intent,
                "bot": {"name": bot["name"], "body": bot["body"]},
                "computerId": computer_id,
                "revision": revision,
                **({"computerAccess": data["computerAccess"]} if "computerAccess" in data else {}),
                "profile": data["profile"],
            },
        )

    def reauthorize_native_bot(
        self, project_id: str, data: ShadowNativeReauthorization
    ) -> ShadowNativeHostedBot:
        """Renew a matching grant for a stopped Bot. Starting it is a separate decision."""
        if set(data) != {"intent", "computerId", "botId", "generation", "profile"}:
            raise ValueError("Invalid model reauthorization")
        _native_bot_route(project_id, data["computerId"], data["botId"])
        if (
            not isinstance(data["intent"], str) or not _UUID.fullmatch(data["intent"])
            or not isinstance(data["profile"], str) or not re.fullmatch(r"[a-f0-9]{64}", data["profile"])
            or type(data["generation"]) is not int or not 1 <= data["generation"] <= 2_147_483_646
        ):
            raise ValueError("Invalid model reauthorization")
        return self._platform(_native_hosting_targets(project_id), "PUT", dict(data))

    def get_native_hosted_bot(
        self, project_id: str, computer_id: str, bot_id: str
    ) -> ShadowNativeBotState:
        return self._platform(_native_bot_route(project_id, computer_id, bot_id))

    def change_native_hosted_bot(
        self, project_id: str, computer_id: str, bot_id: str, data: ShadowNativeBotChange
    ) -> ShadowNativeBotReceipt:
        """Drain, wait for canStart, then submit the desired revision with a fresh intent."""
        _check_native_change(data)
        return self._platform(_native_bot_route(project_id, computer_id, bot_id), "POST", dict(data))

    def create_managed_computer(self, fields: dict[str, Any], key: str) -> dict[str, str]:
        return self._platform("/api/cloud/computers", "POST", fields, {"Idempotency-Key": key})

    def provision_computer_runtime(self, computer_id: str, spec: dict[str, Any] | None = None) -> dict[str, Any]:
        return self._platform("/api/cloud/computers/" + _part(computer_id) + "/runtime",
                             "PUT", {"spec": spec} if spec is not None else {})

    def control_managed_computer(self, computer_id: str, command: dict[str, Any]) -> dict[str, Any]:
        return self._platform("/api/cloud/computers/" + _part(computer_id) + "/actions", "POST", command)
