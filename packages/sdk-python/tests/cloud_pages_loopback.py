"""Read the server integration fixture through the synchronous SDK."""

import json
import sys

from shadowob_sdk import ShadowClient


def main():
    config = json.load(sys.stdin)
    with ShadowClient(config["origin"], config["bearer"]) as client:
        json.dump({
            "workspaces": [w["workspaceId"] for w in client.list_sandbox_workspaces()],
            "computers": [c["workspace"]["workspaceId"]
                          for c in client.get_computer_control()["computers"]],
            "hostings": [h["id"] for h in client.list_hostings()],
            "revisions": [r["revision"] for r in client.get_hosting(config["hosting"])["revisions"]],
        }, sys.stdout)


if __name__ == "__main__":
    main()
