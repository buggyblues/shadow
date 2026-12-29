"""Exercise the real SDK with ephemeral accounts created by business-http.integration.test.ts."""
import json
import sys
from threading import Event
from urllib.parse import urlsplit
from uuid import uuid4

from shadowob_sdk.errors import ShadowRequestError
from shadowob_sdk.platform import ShadowPlatformClient


def main():
    context = json.load(sys.stdin)
    origin = context["origin"]
    if urlsplit(origin).hostname != "127.0.0.1" or not origin.startswith("http://"):
        raise ValueError("This fixture needs an isolated loopback server")

    with ShadowPlatformClient(origin) as buyer, ShadowPlatformClient(origin) as owner:
        for sdk, name in ((buyer, "buyer"), (owner, "seller")):
            identity = context[name]
            sdk.sign_in(identity["email"], identity["password"])
            assert sdk.business.account()["userId"] == identity["id"]

        api = buyer.business
        seller = owner.business
        other = context["seller"]["id"]
        friendship = api.request_friend({"userId": other})
        assert any(item["friendshipId"] == friendship["id"] for item in seller.pending())
        seller.accept_friend(friendship["id"])
        direct = api.open_direct({"userId": other})
        changed = Event()
        with owner.watch_conversation(direct["id"], changed.set):
            message = api.send(direct["id"], {"content": "Loopback purchase"})
            assert changed.wait(timeout=4), "missing Python conversation signal"
        try:
            with owner.watch_conversation(str(uuid4()), changed.set):
                raise AssertionError("Unexpected access to an unknown channel")
        except PermissionError:
            pass
        assert seller.messages(direct["id"])["messages"][0]["id"] == message["id"]

        if context.get("filesEnabled"):
            metadata = {"clientId": str(uuid4()), "replyToId": message["id"]}
            blob = b"\x00\xffabc"
            sent = api.send_attachment(direct["id"], metadata, "作品.bin", blob)
            attachment_id = sent["attachments"][0]["id"]
            assert seller.download_attachment(direct["id"], sent["id"], attachment_id) == blob
            api.delete_message(sent["id"])

        initial = api.get_wallet()["balance"]
        shop = context["shop"]
        product = context["product"]
        assert any(p["id"] == product for p in api.list_products(shop)["items"])
        purchase = {"expectedAmount": 72, "idempotencyKey": str(uuid4())}
        receipt = api.buy_product(shop, product, purchase)
        order = receipt["order"]
        assert api.buy_product(shop, product, purchase)["order"]["id"] == order["id"]
        assert api.get_order(order["id"])["totalAmount"] == 72
        assert api.verify(receipt["entitlement"]["id"])["active"]
        assert api.check_access({"shopId": shop, **context["resource"]})["allowed"]
        assert not api.order_deliveries(order["id"])["items"]
        api.send_tip({"recipientUserId": other, "amount": 11, "idempotencyKey": str(uuid4())})
        assert seller.tips()["tips"][0]["amount"] == 11
        assert api.get_wallet()["balance"] == initial - 83
        try:
            api.statistics()
        except ShadowRequestError as exc:
            assert exc.status == 403 and exc.code == "ADMIN_REQUIRED"
        else:
            raise AssertionError("ordinary member reached admin service")
        buyer.sign_out()
        try:
            api.get_wallet()
        except ShadowRequestError as exc:
            assert exc.status == 401
        else:
            raise AssertionError("session remained valid")
        owner.sign_out()
        print(json.dumps({"orderId": order["id"], "channelId": direct["id"]}))


if __name__ == "__main__":
    main()
