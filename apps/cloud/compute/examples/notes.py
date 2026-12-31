"""Small Bot. The controller persists the returned state per session."""
import json
import sys


def handle(event):
    if event["type"] == "hello":
        return {"type": "ready", "protocol": 1}
    number = event["state"].get("count", 0) + 1
    return {
        "id": event["id"],
        "reply": f"#{number} {event['text'][:500]}",
        "state": {"count": number},
    }


if __name__ == "__main__":
    for line in sys.stdin:
        print(json.dumps(handle(json.loads(line))), flush=True)
