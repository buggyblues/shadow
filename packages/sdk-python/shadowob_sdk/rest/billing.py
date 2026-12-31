from __future__ import annotations

import json
from typing import Any
from uuid import UUID
from ..business import BusinessPayment, BusinessPaymentDetail, BusinessPaymentHistory
from ..types import (
    ShadowCommunityAsset,
    ShadowCommunityAssetGrant,
    ShadowEntitlement,
    ShadowOAuthCommerceEntitlementAccess,
    ShadowOAuthCommerceEntitlementRedeemResult,
    ShadowSettlementLine,
)
from .transport import RestTransport


class BillingMethods(RestTransport):
    # ── Community Economy ──────────────────────────────────────────────

    def list_community_assets(
        self,
    ) -> dict[str, list[ShadowCommunityAsset | dict[str, Any]]]:
        return self._get("/api/economy/assets")

    def get_community_asset(
        self, grant_id: str
    ) -> ShadowCommunityAsset | dict[str, Any]:
        return self._get(f"/api/economy/assets/{grant_id}")

    def consume_community_asset(
        self, grant_id: str, *, idempotency_key: str
    ) -> dict[str, ShadowCommunityAssetGrant | dict[str, Any]]:
        return self._post(
            f"/api/economy/assets/{grant_id}/consume",
            json={"idempotencyKey": idempotency_key},
        )

    def lock_community_asset(
        self, grant_id: str, *, idempotency_key: str
    ) -> dict[str, ShadowCommunityAssetGrant | dict[str, Any]]:
        return self._post(
            f"/api/economy/assets/{grant_id}/lock",
            json={"idempotencyKey": idempotency_key},
        )

    def unlock_community_asset(
        self, grant_id: str, *, idempotency_key: str
    ) -> dict[str, ShadowCommunityAssetGrant | dict[str, Any]]:
        return self._post(
            f"/api/economy/assets/{grant_id}/unlock",
            json={"idempotencyKey": idempotency_key},
        )

    def revoke_community_asset(
        self, grant_id: str, *, idempotency_key: str, reason: str | None = None
    ) -> dict[str, ShadowCommunityAssetGrant | dict[str, Any]]:
        payload = {"idempotencyKey": idempotency_key}
        if reason is not None:
            payload["reason"] = reason
        return self._post(f"/api/economy/assets/{grant_id}/revoke", json=payload)

    def send_tip(
        self,
        *,
        recipient_user_id: str,
        amount: int,
        idempotency_key: str,
        message: str | None = None,
        context: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "recipientUserId": recipient_user_id,
            "amount": amount,
            "idempotencyKey": idempotency_key,
        }
        if message is not None:
            payload["message"] = message
        if context is not None:
            payload["context"] = context
        return self._post("/api/economy/tips", json=payload)

    def list_tips(self) -> dict[str, Any]:
        return self._get("/api/economy/tips")

    def send_gift(
        self,
        *,
        recipient_user_id: str,
        idempotency_key: str,
        assets: list[dict[str, Any]] | None = None,
        currencies: list[dict[str, Any]] | None = None,
        message: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "recipientUserId": recipient_user_id,
            "idempotencyKey": idempotency_key,
        }
        if assets is not None:
            payload["assets"] = assets
        if currencies is not None:
            payload["currencies"] = currencies
        if message is not None:
            payload["message"] = message
        return self._post("/api/economy/gifts", json=payload)

    def list_gifts(self) -> dict[str, Any]:
        return self._get("/api/economy/gifts")

    def list_settlements(
        self, *, limit: int | None = None, offset: int | None = None
    ) -> dict[str, list[ShadowSettlementLine | dict[str, Any]]]:
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return self._get("/api/economy/settlements", params=params or None)

    def settle_available_settlements(
        self,
    ) -> dict[str, list[ShadowSettlementLine | dict[str, Any]]]:
        return self._post("/api/economy/settlements/settle")

    # ── Recharge (Stripe) ─────────────────────────────────────────────

    def get_recharge_config(self) -> dict[str, Any]:
        return self._get("/api/v1/recharge/config")

    def create_recharge_intent(
        self,
        *,
        tier: str,
        idempotency_key: str,
        custom_amount: int | None = None,
        currency: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"tier": tier, "idempotencyKey": idempotency_key}
        if custom_amount is not None:
            payload["customAmount"] = custom_amount
        if currency is not None:
            payload["currency"] = currency
        return self._post("/api/v1/recharge/create-intent", json=payload)

    def get_recharge_history(
        self, *, limit: int | None = None, offset: int | None = None
    ) -> BusinessPaymentHistory:
        params: dict[str, Any] = {}
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return self._get("/api/v1/recharge/history", params=params or None)

    def get_recharge_detail(self, order_id: str) -> BusinessPaymentDetail:
        return self._get(f"/api/v1/recharge/orders/{UUID(order_id)}")

    def confirm_recharge_payment(self, payment_intent_id: str) -> BusinessPayment:
        return self._post(
            "/api/v1/recharge/confirm", json={"paymentIntentId": payment_intent_id}
        )

    def get_entitlements(self, server_id: str) -> list[ShadowEntitlement | dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/shop/entitlements")

    def get_all_entitlements(self) -> list[ShadowEntitlement | dict[str, Any]]:
        return self._get("/api/entitlements")

    def get_entitlement(self, entitlement_id: str) -> ShadowEntitlement | dict[str, Any]:
        return self._get(f"/api/entitlements/{entitlement_id}")

    def get_oauth_commerce_entitlement_access(
        self,
        *,
        resource_type: str | None = None,
        resource_id: str | None = None,
        capability: str | None = None,
    ) -> ShadowOAuthCommerceEntitlementAccess | dict[str, Any]:
        params: dict[str, Any] = {}
        if resource_type is not None:
            params["resourceType"] = resource_type
        if resource_id is not None:
            params["resourceId"] = resource_id
        if capability is not None:
            params["capability"] = capability
        return self._get("/api/oauth/commerce/entitlements", params=params)

    def redeem_oauth_commerce_entitlement(
        self,
        *,
        idempotency_key: str,
        resource_type: str | None = None,
        resource_id: str | None = None,
        capability: str | None = None,
        metadata: dict[str, str | int | float | bool | None] | None = None,
    ) -> ShadowOAuthCommerceEntitlementRedeemResult | dict[str, Any]:
        payload: dict[str, Any] = {"idempotencyKey": idempotency_key}
        if resource_type is not None:
            payload["resourceType"] = resource_type
        if resource_id is not None:
            payload["resourceId"] = resource_id
        if capability is not None:
            payload["capability"] = capability
        if metadata is not None:
            payload["metadata"] = metadata
        return self._post("/api/oauth/commerce/entitlements/redeem", json=payload)

    def verify_entitlement(self, entitlement_id: str) -> dict[str, Any]:
        return self._get(f"/api/entitlements/{entitlement_id}/verify")

    def cancel_entitlement(
        self,
        entitlement_id: str,
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if reason is not None:
            payload["reason"] = reason
        return self._post(f"/api/entitlements/{entitlement_id}/cancel", json=payload)

    def cancel_entitlement_renewal(
        self,
        entitlement_id: str,
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {}
        if reason is not None:
            payload["reason"] = reason
        return self._post(f"/api/entitlements/{entitlement_id}/cancel-renewal", json=payload)
