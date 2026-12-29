import httpx
import pytest

from shadowob_sdk import ShadowPlatformClient


def test_page_methods_send_cursors_to_the_right_endpoints():
    paths = []

    def handle(request):
        paths.append(request.url.raw_path.decode())
        return httpx.Response(200, json={"next": None})

    with ShadowPlatformClient("https://cloud.test", transport=httpx.MockTransport(handle)) as client:
        client.list_sandbox_workspaces_page(limit=2, cursor="next /id")
        client.list_hostings_page()
        client.get_hosting_page("one", limit=50, cursor=7)
        client.get_computer_control_page(cursor="next")
    assert paths == [
        "/api/cloud/sandbox-workspaces?limit=2&cursor=next+%2Fid",
        "/api/cloud/hostings?limit=30",
        "/api/cloud/hostings/one?limit=50&cursor=7",
        "/api/cloud/computers?limit=30&cursor=next",
    ]


def test_inventory_calls_follow_continuations():
    def handle(request):
        path = request.url.path
        assert request.url.params["limit"] == "100"
        second = "cursor" in request.url.params
        key = "computers" if path.endswith("/computers") else "revisions" if path.endswith("/one") else "items"
        cursor = 4 if key == "revisions" else "page"
        return httpx.Response(200, json={
            key: [{"id": "second" if second else "first"}],
            "next": None if second else cursor,
        })

    with ShadowPlatformClient("https://cloud.test", transport=httpx.MockTransport(handle)) as client:
        rows = [{"id": "first"}, {"id": "second"}]
        assert client.list_sandbox_workspaces() == rows
        assert client.list_hostings() == rows
        assert client.get_computer_control() == {"computers": rows}
        assert client.get_hosting("one") == {"revisions": rows}


def test_preserve_metadata_and_leave_pages_unchanged(monkeypatch):
    first = {"computers": [1], "usage": {"bytes": 4}, "next": "page"}
    pages = iter([first, {"computers": [2], "usage": {"bytes": 8}, "next": None}])
    with ShadowPlatformClient("https://cloud.test") as client:
        monkeypatch.setattr(client, "_cloud_page", lambda *args: next(pages))
        assert client.get_computer_control() == {"computers": [1, 2], "usage": {"bytes": 4}}
    assert first == {"computers": [1], "usage": {"bytes": 4}, "next": "page"}


@pytest.mark.parametrize(("bad", "message"), [
    ({"items": [1]}, "CLOUD_CURSOR_INVALID"),
    ({"items": [1], "next": 4}, "CLOUD_CURSOR_INVALID"),
    ({"items": [1], "next": []}, "CLOUD_CURSOR_INVALID"),
    ({"items": [1], "next": "loop"}, "CLOUD_CURSOR_INVALID"),
    ({"items": [], "next": "other"}, "CLOUD_CURSOR_INVALID"),
    ({"items": None, "next": None}, "CLOUD_PAGE_INVALID"),
    ([1, 2], "CLOUD_PAGE_INVALID"),
])
def test_reject_invalid_inventory_pages(bad, message):
    pages = iter([{"items": [1], "next": "loop"}, bad])

    def handle(request):
        return httpx.Response(200, json=next(pages))

    with ShadowPlatformClient("https://cloud.test", transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(ValueError, match=message):
            client.list_hostings()


@pytest.mark.parametrize("cursor", ["3", 0, 2.5, 5, 6, True])
def test_reject_out_of_order_and_malformed_revisions(cursor):
    cursors = iter([5, cursor])

    def handle(request):
        return httpx.Response(200, json={"revisions": [{}], "next": next(cursors)})

    with ShadowPlatformClient("https://cloud.test", transport=httpx.MockTransport(handle)) as client:
        with pytest.raises(ValueError, match="CLOUD_CURSOR_INVALID"):
            client.get_hosting("one")
