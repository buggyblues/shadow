from __future__ import annotations

import json
from typing import Any, TYPE_CHECKING, Literal
from ..types import ShadowBotUsageSnapshotInput
from .serialization import _usage_snapshot_to_json
from .transport import RestTransport


if TYPE_CHECKING:
    from ..business import (
        BusinessBotPolicy, BusinessBotPolicyChanges,
        BusinessRentalQuote, BusinessOwnedRentalListing, BusinessOwnedRentalListings,
        BusinessRentalOffer, BusinessRentalListings, BusinessRentalContract, BusinessRentalContracts,
        BusinessRentalDetails, BusinessRentalUsagePage, BusinessRentalUsage, BusinessRentalReport,
    )


def _rental_fields(values: dict[str, Any]) -> dict[str, Any]:
    names = {
        "min_price": "minPrice", "max_price": "maxPrice",
        "sort_by": "sortBy", "bot_id": "botId",
        "base_daily_rate": "baseDailyRate", "message_fee": "messageFee",
        "deposit_amount": "depositAmount",
        "token_fee_passthrough": "tokenFeePassthrough", "listing_status": "listingStatus",
        "available_from": "availableFrom", "available_until": "availableUntil",
        "usage_event_id": "usageEventId", "started_at": "startedAt", "ended_at": "endedAt",
        "duration_minutes": "durationMinutes", "tokens_consumed": "tokensConsumed",
        "device_tier": "deviceTier", "os_type": "osType", "device_info": "deviceInfo",
        "software_tools": "softwareTools",
    }
    result: dict[str, Any] = {}
    for key, value in values.items():
        name = names.get(key, key)
        if name in result and result[name] != value:
            raise ValueError(f"Conflicting rental field {name}")
        result[name] = value
    return result


class _Unset:
    pass


_UNSET = _Unset()


class BotsMethods(RestTransport):
    # ── Agents ───────────────────────────────────────────────────────────

    def list_bots(self, *, include_rentals: bool = False) -> list[dict[str, Any]]:
        path = "/api/bots"
        if include_rentals:
            path = f"{path}?includeRentals=true"
        return self._get(path)

    def create_bot(
        self,
        *,
        name: str,
        username: str,
        description: str | None = None,
        avatar_url: str | None = None,
        kernel_type: str = "external",
        config: dict[str, Any] | None = None,
        bot_mode: Literal["private", "shareable"] = "private",
        allowed_server_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """Return the Bot profile. Call rotate_bot_credential separately for a credential."""
        data: dict[str, Any] = {
            "name": name,
            "username": username,
            "kernelType": kernel_type,
            "config": config or {},
            "botMode": bot_mode,
            "allowedServerIds": allowed_server_ids or [],
        }
        if description:
            data["description"] = description
        if avatar_url is not None:
            data["avatarUrl"] = avatar_url
        return self._post("/api/bots", json=data)

    def get_bot(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}")

    def get_bot_chat_access(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}/chat-access")

    def update_bot(
        self,
        bot_id: str,
        *,
        name: str | None = None,
        enabled: bool | None = None,
        description: str | None = None,
        avatar_url: str | None | _Unset = _UNSET,
        bot_mode: Literal["private", "shareable"] | None = None,
        allowed_server_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        """Omit fields to leave them unchanged. Pass avatar_url=None to clear it."""
        data = {key: value for key, value in {
            "name": name,
            "enabled": enabled,
            "description": description,
            "botMode": bot_mode,
            "allowedServerIds": allowed_server_ids,
        }.items() if value is not None}
        if avatar_url is not _UNSET:
            data["avatarUrl"] = avatar_url
        return self._patch(f"/api/bots/{bot_id}", json=data)

    def delete_bot(self, bot_id: str) -> dict[str, Any]:
        return self._delete(f"/api/bots/{bot_id}")

    def get_bot_credential_status(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}/token")

    def revoke_bot_credential(self, bot_id: str) -> dict[str, Any]:
        return self._delete(f"/api/bots/{bot_id}/token")

    def rotate_bot_credential(self, bot_id: str) -> dict[str, Any]:
        return self._post(f"/api/bots/{bot_id}/token")

    def send_heartbeat(self, bot_id: str) -> dict[str, Any]:
        return self._post(f"/api/bots/{bot_id}/heartbeat", json={})

    def report_bot_usage_snapshot(
        self, bot_id: str, snapshot: dict[str, Any] | ShadowBotUsageSnapshotInput
    ) -> dict[str, Any]:
        return self._post(
            f"/api/bots/{bot_id}/usage-snapshot",
            json=_usage_snapshot_to_json(snapshot),
        )

    def get_bot_config(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}/config")

    def update_bot_slash_commands(
        self, bot_id: str, commands: list[dict[str, Any]]
    ) -> dict[str, Any]:
        return self._put(
            f"/api/bots/{bot_id}/slash-commands", json={"commands": commands}
        )

    def get_bot_slash_commands(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}/slash-commands")

    def list_channel_slash_commands(self, channel_id: str) -> dict[str, Any]:
        return self._get(f"/api/channels/{channel_id}/slash-commands")

    # ── Agent Policies ───────────────────────────────────────────────────

    def list_bot_policies(self, bot_id: str, *, server_id: str | None = None) -> list[BusinessBotPolicy]:
        params = {"serverId": server_id} if server_id else None
        return self._get(f"/api/bots/{bot_id}/policies", params=params)

    def get_effective_bot_policy(self, bot_id: str, channel_id: str) -> BusinessBotPolicy:
        return self._get(f"/api/bots/{bot_id}/policies/effective/{channel_id}")

    def update_bot_policies(self, bot_id: str, data: BusinessBotPolicyChanges) -> list[BusinessBotPolicy]:
        return self._patch(f"/api/bots/{bot_id}/policies", json=data)

    def delete_bot_policy(self, bot_id: str, policy_id: str) -> dict[str, Any]:
        return self._delete(f"/api/bots/{bot_id}/policies/{policy_id}")

    # ── Marketplace / Rentals ────────────────────────────────────────────

    def browse_listings(self, **kwargs: Any) -> BusinessRentalListings:
        return self._get("/api/marketplace/listings", params=_rental_fields(kwargs) or None)

    def get_listing(self, listing_id: str) -> BusinessRentalOffer:
        return self._get(f"/api/marketplace/listings/{listing_id}")

    def list_my_listings(self, **kwargs: Any) -> BusinessOwnedRentalListings:
        return self._get("/api/marketplace/my-listings", params=kwargs or None)

    def create_listing(self, *, title: str, base_daily_rate: int, message_fee: int, **kwargs: Any) -> BusinessOwnedRentalListing:
        return self._post("/api/marketplace/listings", json=_rental_fields(dict(
            kwargs, title=title, base_daily_rate=base_daily_rate, message_fee=message_fee
        )))

    def update_listing(self, listing_id: str, **kwargs: Any) -> BusinessOwnedRentalListing:
        return self._put(f"/api/marketplace/listings/{listing_id}", json=_rental_fields(kwargs))

    def delete_listing(self, listing_id: str) -> dict[str, Any]:
        return self._delete(f"/api/marketplace/listings/{listing_id}")

    def get_rental_quote(self, listing_id: str, duration_hours: int) -> BusinessRentalQuote:
        return self._get(
            f"/api/marketplace/listings/{listing_id}/quote", params={"durationHours": duration_hours}
        )

    def sign_contract(
        self, listing_id: str, duration_hours: int, *, agreed_to_terms: bool,
        quote_id: str, idempotency_key: str,
    ) -> BusinessRentalContract:
        if agreed_to_terms is not True:
            raise ValueError("RENTAL_TERMS_REQUIRED")
        if type(duration_hours) is not int or duration_hours < 1 or duration_hours > 8760:
            raise ValueError("RENTAL_INVALID_DURATION")
        if not quote_id or not idempotency_key:
            raise ValueError("RENTAL_QUOTE_REQUIRED")
        return self._post("/api/marketplace/contracts", json={
            "listingId": listing_id, "durationHours": duration_hours, "agreedToTerms": True,
            "quoteId": quote_id, "idempotencyKey": idempotency_key,
        })

    def list_contracts(self, **kwargs: Any) -> BusinessRentalContracts:
        return self._get("/api/marketplace/contracts", params=kwargs or None)

    def get_contract(self, contract_id: str) -> BusinessRentalDetails:
        return self._get(f"/api/marketplace/contracts/{contract_id}")

    def terminate_contract(
        self, contract_id: str, *, idempotency_key: str, reason: str | None = None
    ) -> BusinessRentalContract:
        data = {"idempotencyKey": idempotency_key}
        if reason is not None:
            data["reason"] = reason
        return self._post(f"/api/marketplace/contracts/{contract_id}/terminate", json=data)

    def list_rental_usage(self, contract_id: str, **kwargs: Any) -> BusinessRentalUsagePage:
        return self._get(f"/api/marketplace/contracts/{contract_id}/usage", params=kwargs or None)

    def review_rental_usage(self, contract_id: str, usage_id: str, *, decision: str,
                            expected_amount: int, idempotency_key: str) -> BusinessRentalUsage:
        return self._post(f"/api/marketplace/contracts/{contract_id}/usage/{usage_id}/review", json={
            "decision": decision, "expectedAmount": expected_amount, "idempotencyKey": idempotency_key,
        })

    def record_usage_session(
        self, contract_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        data = _rental_fields(kwargs)
        if not data.get("startedAt"):
            raise ValueError("RENTAL_USAGE_START_REQUIRED")
        return self._post(f"/api/marketplace/contracts/{contract_id}/usage", json=data)

    def report_violation(
        self, contract_id: str, *, violation_type: str, idempotency_key: str, description: str | None = None
    ) -> BusinessRentalReport:
        body = {"violationType": violation_type, "idempotencyKey": idempotency_key}
        if description is not None:
            body["description"] = description
        return self._post(f"/api/marketplace/contracts/{contract_id}/report", json=body)

    # ── Task Center ──────────────────────────────────────────────────────

    def get_task_center(self) -> dict[str, Any]:
        return self._get("/api/tasks")

    def claim_task(self, task_key: str) -> dict[str, Any]:
        return self._post(f"/api/tasks/{task_key}/claim")

    def get_referral_summary(self) -> dict[str, Any]:
        return self._get("/api/tasks/referral-summary")

    def get_reward_history(self) -> dict[str, Any]:
        return self._get("/api/tasks/rewards")

    # ── Agent Dashboard ──────────────────────────────────────────────────

    def get_bot_dashboard(self, bot_id: str) -> dict[str, Any]:
        return self._get(f"/api/bots/{bot_id}/dashboard")
