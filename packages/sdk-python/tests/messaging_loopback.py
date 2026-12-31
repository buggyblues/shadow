"""Exercise both clients against a single isolated messaging fixture."""

import json
import sys
from urllib.parse import urlsplit

from shadowob_sdk import ShadowClient


def main():
    data = json.load(sys.stdin)
    target = urlsplit(data["origin"])
    if target.scheme != "http" or target.hostname != "127.0.0.1":
        raise ValueError("Loopback required")
    with ShadowClient(data["origin"], data["token"]) as client:
        channel = data["channel"]
        old = data["message"]
        marker = data["marker"]
        assert client.search_messages(marker, channel_id=channel)["messages"][0]["id"] == old
        assert client.pin_message(channel, old)["isPinned"]
        assert client.get_pinned_messages(channel)["messages"][0]["id"] == old
        assert not client.unpin_message(channel, old)["isPinned"]
        new = client.send_message(channel, marker + " reply")
        assert client.pin_message(channel, new["id"])["isPinned"]
        assert any(item["id"] == data["invite"] for item in client.list_invites())
        client.deactivate_invite(data["invite"])
        assert client.delete_invite(data["invite"])["ok"]
        print(json.dumps({"id": new["id"]}))


if __name__ == "__main__":
    main()
