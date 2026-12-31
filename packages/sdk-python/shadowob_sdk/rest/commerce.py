from __future__ import annotations

import json
from typing import Any
from ..business import BusinessCardChoices, BusinessCheckoutPreview, BusinessPurchase, BusinessReview, BusinessRefundProgressPage
from ..types import (
    ShadowCommerceProductContext,
    ShadowCommunityAssetDefinition,
    ShadowPaidFileOpenResult,
)
from .transport import RestTransport


def _purchase(
    key: str, amount: int, auto_renew: bool, sku_id: str | None,
    destination_kind: str | None = None, destination_id: str | None = None,
) -> dict[str, Any]:
    if type(amount) is not int or not 1 <= amount <= 2147483647:
        raise ValueError("Expected a positive integer amount")
    if type(auto_renew) is not bool:
        raise ValueError("auto_renew must be a boolean")
    if (destination_kind, destination_id) != (None, None) and (destination_kind != "channel" or not destination_id):
        raise ValueError("Expected a channel delivery target")
    payload: dict[str, Any] = {
        "idempotencyKey": key, "expectedAmount": amount,
    }
    if auto_renew:
        payload["autoRenew"] = True
    if sku_id is not None:
        payload["skuId"] = sku_id
    if destination_kind is not None:
        payload["destinationKind"] = destination_kind
    if destination_id is not None:
        payload["destinationId"] = destination_id
    return payload


class CommerceMethods(RestTransport):
    # ── Shop ─────────────────────────────────────────────────────────────

    def get_shop(self, server_id: str) -> dict[str, Any]:
        return self._get(f"/api/servers/{server_id}/shop")

    def get_my_shop(self) -> dict[str, Any]:
        return self._get("/api/me/shop")

    def upsert_my_shop(self, **kwargs: Any) -> dict[str, Any]:
        return self._post("/api/me/shop", json=kwargs)

    def get_user_shop(self, user_id: str) -> dict[str, Any]:
        return self._get(f"/api/users/{user_id}/shop")

    def get_managed_user_shop(self, user_id: str) -> dict[str, Any]:
        return self._get(f"/api/users/{user_id}/shop/manage")

    def upsert_managed_user_shop(self, user_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._post(f"/api/users/{user_id}/shop/manage", json=kwargs)

    def get_shop_by_id(self, shop_id: str) -> dict[str, Any]:
        return self._get(f"/api/shops/{shop_id}")

    def list_products(
        self, shop_id: str, *, status: str | None = None, category_id: str | None = None,
        keyword: str | None = None, limit: int | None = None, offset: int | None = None,
    ) -> dict[str, Any]:
        params = {key: value for key, value in {
            "status": status, "categoryId": category_id, "keyword": keyword,
            "limit": limit, "offset": offset,
        }.items() if value is not None}
        return self._get(f"/api/shops/{shop_id}/products", params=params or None)

    def create_product(self, shop_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._post(f"/api/shops/{shop_id}/products", json=kwargs)

    def get_product(self, product_id: str) -> dict[str, Any]:
        return self._get(f"/api/products/{product_id}")

    def get_commerce_product_context(
        self, product_id: str
    ) -> ShadowCommerceProductContext | dict[str, Any]:
        return self._get(f"/api/commerce/products/{product_id}/context")

    def update_product(
        self, shop_id: str, product_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._put(f"/api/shops/{shop_id}/products/{product_id}", json=kwargs)

    def archive_product(self, shop_id: str, product_id: str) -> dict[str, Any]:
        return self._delete(f"/api/shops/{shop_id}/products/{product_id}")

    def buy_product(
        self,
        shop_id: str,
        product_id: str,
        *,
        idempotency_key: str,
        expected_amount: int,
        auto_renew: bool = False,
        sku_id: str | None = None,
        destination_kind: str | None = None,
        destination_id: str | None = None,
    ) -> BusinessPurchase:
        payload = _purchase(idempotency_key, expected_amount, auto_renew, sku_id, destination_kind, destination_id)
        return self._post(f"/api/shops/{shop_id}/products/{product_id}/purchase", json=payload)

    def purchase_commerce_offer(
        self,
        offer_id: str,
        *,
        idempotency_key: str,
        expected_amount: int,
        auto_renew: bool = False,
        sku_id: str | None = None,
        destination_kind: str | None = None,
        destination_id: str | None = None,
    ) -> BusinessPurchase:
        payload = _purchase(idempotency_key, expected_amount, auto_renew, sku_id, destination_kind, destination_id)
        return self._post(f"/api/commerce/offers/{offer_id}/purchase", json=payload)

    def get_commerce_offer_checkout_preview(
        self,
        offer_id: str,
        *,
        sku_id: str | None = None,
        viewer_user_id: str | None = None,
    ) -> BusinessCheckoutPreview:
        params: dict[str, Any] = {}
        if sku_id is not None:
            params["skuId"] = sku_id
        if viewer_user_id is not None:
            params["viewerUserId"] = viewer_user_id
        return self._get(
            f"/api/commerce/offers/{offer_id}/checkout-preview",
            params=params or None,
        )

    def create_commerce_offer(self, shop_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._post(f"/api/shops/{shop_id}/offers", json=kwargs)

    def list_commerce_offers(self, shop_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._get(f"/api/shops/{shop_id}/offers", params=kwargs or None)

    def create_commerce_deliverable(
        self, shop_id: str, offer_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._post(
            f"/api/shops/{shop_id}/offers/{offer_id}/deliverables", json=kwargs
        )

    def list_shop_asset_definitions(
        self, shop_id: str
    ) -> dict[str, list[ShadowCommunityAssetDefinition | dict[str, Any]]]:
        return self._get(f"/api/shops/{shop_id}/assets")

    def create_shop_asset_definition(
        self, shop_id: str, **kwargs: Any
    ) -> ShadowCommunityAssetDefinition | dict[str, Any]:
        return self._post(f"/api/shops/{shop_id}/assets", json=kwargs)

    def update_shop_asset_definition(
        self, shop_id: str, asset_definition_id: str, **kwargs: Any
    ) -> ShadowCommunityAssetDefinition | dict[str, Any]:
        return self._patch(
            f"/api/shops/{shop_id}/assets/{asset_definition_id}", json=kwargs
        )

    def purchase_message_commerce_card(
        self,
        message_id: str,
        card_id: str,
        *,
        idempotency_key: str,
        expected_amount: int,
        auto_renew: bool = False,
        sku_id: str | None = None,
    ) -> BusinessPurchase:
        payload = _purchase(idempotency_key, expected_amount, auto_renew, sku_id)
        return self._post(f"/api/messages/{message_id}/commerce-cards/{card_id}/purchase", json=payload)

    def request_refund_review(
        self, entitlement_id: str, *, reason: str, evidence: dict[str, Any] | None = None,
    ) -> BusinessReview:
        payload: dict[str, Any] = {"reason": reason}
        if evidence is not None:
            payload["evidence"] = evidence
        return self._post(f"/api/entitlements/{entitlement_id}/refund-requests", json=payload)

    def refund_requests(
        self, entitlement_id: str, *, limit: int | None = None, offset: int | None = None,
    ) -> BusinessRefundProgressPage:
        params = {k: v for k, v in {"limit": limit, "offset": offset}.items() if v is not None}
        return self._get(f"/api/entitlements/{entitlement_id}/refund-requests", params=params or None)

    def list_commerce_product_cards(
        self,
        *,
        channel_id: str,
        keyword: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> BusinessCardChoices:
        values = {"channelId": channel_id, "keyword": keyword, "limit": limit, "offset": offset}
        params = {key: value for key, value in values.items() if value is not None}
        return self._get("/api/commerce/product-picker", params=params)

    def open_paid_file(self, file_id: str) -> ShadowPaidFileOpenResult | dict[str, Any]:
        return self._post(f"/api/paid-files/{file_id}/open")

    def list_shop_entitlements(self, shop_id: str, **kwargs: Any) -> list[dict[str, Any]]:
        return self._get(f"/api/shops/{shop_id}/entitlements", params=kwargs or None)

    def update_shop(self, server_id: str, **kwargs: Any) -> dict[str, Any]:
        return self._put(f"/api/servers/{server_id}/shop", json=kwargs)

    def list_categories(self, server_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/shop/categories")

    def create_category(
        self, server_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._post(
            f"/api/servers/{server_id}/shop/categories", json=kwargs
        )

    def update_category(
        self, server_id: str, category_id: str, **kwargs: Any
    ) -> dict[str, Any]:
        return self._put(
            f"/api/servers/{server_id}/shop/categories/{category_id}", json=kwargs
        )

    def delete_category(
        self, server_id: str, category_id: str
    ) -> dict[str, Any]:
        return self._delete(
            f"/api/servers/{server_id}/shop/categories/{category_id}"
        )

    def get_cart(self, server_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/servers/{server_id}/shop/cart")

    def add_to_cart(
        self, server_id: str, product_id: str, quantity: int
    ) -> dict[str, Any]:
        return self._post(
            f"/api/servers/{server_id}/shop/cart",
            json={"productId": product_id, "quantity": quantity},
        )

    def update_cart_item(
        self, server_id: str, item_id: str, quantity: int
    ) -> dict[str, Any]:
        return self._put(
            f"/api/servers/{server_id}/shop/cart/{item_id}",
            json={"quantity": quantity},
        )

    def remove_cart_item(
        self, server_id: str, item_id: str
    ) -> dict[str, Any]:
        return self._delete(f"/api/servers/{server_id}/shop/cart/{item_id}")

    def place_order(
        self,
        shop_id: str,
        *,
        idempotency_key: str,
        expected_amount: int,
        items: list[dict[str, Any]],
        buyer_note: str | None = None,
        shipping_address: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "idempotencyKey": idempotency_key, "expectedAmount": expected_amount, "items": items,
        }
        if buyer_note is not None:
            payload["buyerNote"] = buyer_note
        if shipping_address is not None:
            payload["shippingAddress"] = shipping_address
        return self._post(f"/api/shops/{shop_id}/orders", json=payload)

    def list_orders(
        self, *, shop_id: str | None = None, status: str | None = None,
        limit: int | None = None, offset: int | None = None,
    ) -> dict[str, Any]:
        params = {key: value for key, value in {
            "shopId": shop_id, "status": status, "limit": limit, "offset": offset,
        }.items() if value is not None}
        return self._get("/api/orders", params=params or None)

    def list_shop_orders(self, shop_id: str, **query: Any) -> dict[str, Any]:
        return self._get(f"/api/shops/{shop_id}/orders", params=query or None)

    def get_order(self, order_id: str) -> dict[str, Any]:
        return self._get(f"/api/orders/{order_id}")

    def update_order_status(
        self, shop_id: str, order_id: str, *, status: str,
        tracking_no: str | None = None, seller_note: str | None = None,
    ) -> dict[str, Any]:
        data = {"status": status}
        if tracking_no is not None:
            data["trackingNo"] = tracking_no
        if seller_note is not None:
            data["sellerNote"] = seller_note
        return self._put(f"/api/shops/{shop_id}/orders/{order_id}/status", json=data)

    def cancel_order(self, order_id: str) -> dict[str, Any]:
        return self._post(f"/api/orders/{order_id}/cancel")

    def complete_order(self, order_id: str) -> dict[str, Any]:
        return self._post(f"/api/orders/{order_id}/complete")

    def list_product_reviews(self, product_id: str, **query: Any) -> dict[str, Any]:
        return self._get(f"/api/products/{product_id}/reviews", params=query or None)

    def list_order_reviews(self, order_id: str) -> list[dict[str, Any]]:
        return self._get(f"/api/orders/{order_id}/reviews")

    def create_review(
        self, order_id: str, *, product_id: str, rating: int, content: str | None = None,
        images: list[str] | None = None, is_anonymous: bool | None = None,
    ) -> dict[str, Any]:
        data = {key: value for key, value in {
            "productId": product_id, "rating": rating, "content": content, "images": images,
            "isAnonymous": is_anonymous,
        }.items() if value is not None}
        return self._post(f"/api/orders/{order_id}/reviews", json=data)

    def reply_to_review(self, shop_id: str, review_id: str, reply: str) -> dict[str, Any]:
        return self._put(f"/api/shops/{shop_id}/reviews/{review_id}/reply", json={"reply": reply})

    def get_wallet(self) -> dict[str, Any]:
        return self._get("/api/wallet")

    def get_wallet_transactions(
        self,
        *,
        audience: str | None = None,
        direction: str | None = None,
        limit: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {}
        if audience:
            params["audience"] = audience
        if direction:
            params["direction"] = direction
        if limit is not None:
            params["limit"] = limit
        if offset is not None:
            params["offset"] = offset
        return self._get("/api/wallet/transactions", params=params or None)
