"""Daily rent and settlement against the local Hono fixture. No external service."""
import json
import sys
from urllib.parse import urlsplit
from uuid import uuid4

from shadowob_sdk.client import ShadowClient


def main():
    context = json.load(sys.stdin)
    origin = context["origin"]
    if not origin.startswith("http://") or urlsplit(origin).hostname != "127.0.0.1":
        raise ValueError("Loopback required")
    with ShadowClient(origin, context["owner"]) as owner, ShadowClient(origin, context["tenant"]) as tenant:
        tag = "test" + uuid4().hex[:10]
        listing = owner.create_listing(
            bot_id=context["botId"], title=tag, tags=[tag, "example"],
            base_daily_rate=18, message_fee=1, deposit_amount=7, listing_status="active",
        )
        listing_id = listing["id"]
        assert listing["baseDailyRate"] == 18
        assert owner.update_listing(listing_id, base_daily_rate=19)["baseDailyRate"] == 19
        assert owner.update_listing(listing_id, listing_status="paused")["listingStatus"] == "paused"
        assert owner.update_listing(listing_id, listing_status="active")["listingStatus"] == "active"
        assert owner.list_my_listings()["items"][0]["id"] == listing_id
        result = tenant.browse_listings(keyword=tag, tags=["example", tag], min_price=19)
        assert len(result["items"]) == 1 and result["items"][0]["id"] == listing_id
        assert not tenant.browse_listings(tags=[tag], max_price=18)["items"]
        terms = tenant.get_rental_quote(listing_id, 4)
        assert terms["dueNow"] == 27 and terms["offer"]["baseDailyRate"] == 19
        try:
            tenant.sign_contract(listing_id, 4, agreed_to_terms=False, quote_id=terms["quoteId"], idempotency_key=str(uuid4()))
            raise AssertionError("Missing explicit consent")
        except ValueError as error:
            assert str(error) == "RENTAL_TERMS_REQUIRED"
        key = str(uuid4())

        def sign():
            return tenant.sign_contract(
                listing_id, 4, agreed_to_terms=True, quote_id=terms["quoteId"], idempotency_key=key
            )

        row = sign()
        assert sign()["id"] == row["id"]
        assert tenant.get_contract(row["id"])["contract"]["expiresAt"] is not None
        assert tenant.list_contracts(role="tenant")["items"][0]["id"] == row["id"]
        assert owner.list_contracts(role="owner")["items"][0]["id"] == row["id"]
        assert tenant.list_rental_usage(row["id"])["items"][0]["totalCost"] == 20
        report = tenant.report_violation(row["id"], violation_type="other", idempotency_key=str(uuid4()), description="Unresponsive")
        assert owner.get_contract(row["id"])["reports"] == [report]
        assert owner.terminate_contract(row["id"], idempotency_key=str(uuid4()))["status"] == "completed"
        owner.delete_listing(listing_id)
        print(json.dumps({"contractId": row["id"]}))


if __name__ == "__main__":
    main()
