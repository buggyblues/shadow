"""Copy an explicit file set into two independent, durable releases."""
import base64
import secrets
import time
from concurrent.futures import ThreadPoolExecutor
from native import project, run, until, wait_for_empty_cluster
from hosting import BOT, invoke, status, receipt


def exercise():
    wait_for_empty_cluster()
    tag = secrets.token_hex(4)
    pc, bot, site, limited, other = (name + "-" + tag for name in ("work", "notes", "site", "reader", "second"))
    report = {"test": "snapshot-publish", "runtime": "runc"}

    def put(path, text, key):
        project("files", "put", pc, path, "-", "--key", key+"-"+tag, stdin=text)

    def request(path, code, content=None, version=1):
        item = invoke("app.request", name=site, path=path)
        assert item["version"] == version and item["status"] == code
        if content is not None:
            assert base64.b64decode(item["data"]) == content

    def message(n):
        key = f"test-{n}"
        invoke("bot.send", name=bot, text="hello", key=key, session="test")
        assert receipt(bot, key)["reply"] == f"{n} hello"

    run("project", "issue", "local", other, "--save", other)
    try:
        project("computer", "create", pc, "--runtime", "runc", "--wait")
        project("access", "issue", pc, "reader", "--tools", "file.get", "--save", limited)
        put("index.html", b"<h1>Approved</h1>", "entry")
        put("css/site.css", b"main{color:teal}", "style")
        put("internal.txt", b"fixture-only", "exclude")
        put("raw.bin", b"\xff", "binary")
        put("notes.py", BOT.encode(), "bot")
        source = project("snapshot", "create", pc, "candidate")["snapshot"]
        assert source == project("snapshot", "list", pc)["items"][0]
        assert sorted(source["paths"]) == ["css/site.css","index.html","internal.txt","notes.py","raw.bin"]
        put("index.html", b"changed", "next")
        params = dict(name=site, runtime="runc", version=0, key="stage", computer=pc,
                      snapshotId=source["id"], entry="index.html", include=["css/site.css"])

        def publish(expected=200, profile="demo", **overrides):
            return invoke("app.publish", expected, profile, **{**params, **overrides})

        for auth in ("admin", limited):
            assert publish(403, auth)["error"] == "denied"
        assert publish(404, other)["error"] == "not_found"
        assert publish(404, computer=pc+"-other")["error"] == "not_found"
        for extra in (["missing"], ["raw.bin"], ["../css"], ["index.html"], ["css/site.css"]*2):
            assert publish(400, include=extra)["error"] == "invalid_source"
        assert publish(400, files={"index.html":"x"})["error"] == "invalid_request"
        assert run("cluster", "status")["placed"] == 1
        report.update(otherProjectDenied=True, delegationDenied=True, badSelectionRejected=True)
        started = time.monotonic()
        with ThreadPoolExecutor(6) as pool:
            results = list(pool.map(lambda _: publish(), range(6)))
        assert sum(not x["replayed"] for x in results) == 1 and len({x["sha256"] for x in results}) == 1
        assert publish(409, include=[])["error"] == "conflict"
        report.update(singlePublication=True)
        row = project("bot", "publish", bot, pc, source["id"], "notes.py",
                      "--version", "0", "--key", "initial", "--runtime", "runc", "--wait")
        assert row["state"] == "active" and row["origin"]["paths"] == ["notes.py"]
        v1 = status("app", site, 1, "active")["active"]
        report["twoReleasesMs"] = round((time.monotonic()-started)*1000)
        assert v1["origin"] == {"computer":pc,"snapshotId":source["id"],"snapshot":"candidate",
                               "revision":source["revision"],"entry":"index.html","paths":["css/site.css","index.html"]}
        request("/", 200, b"<h1>Approved</h1>")
        request("/css/site.css", 200, b"main{color:teal}")
        request("/internal.txt", 404)
        request("/notes.py", 404)
        message(1)
        report.update(allowListVerified=True, originalRevision=True)
        project("snapshot", "delete", pc, "candidate", "--confirm", "candidate")
        new_id = project("snapshot", "create", pc, "candidate")["snapshot"]["id"]
        assert new_id != source["id"]
        for op in ("snapshot.delete","snapshot.restore"):
            assert invoke(op,404,computer=pc,snapshot="candidate",confirm="candidate",
                          snapshotId=source["id"])["error"]=="not_found"
        assert project("snapshot","list",pc)["items"][0]["id"]==new_id
        report.update(staleMutationDenied=True)
        assert publish(404, version=1, key="new")["error"] == "not_found"
        assert publish()["replayed"]
        project("computer", "delete", pc, "--confirm", pc, "--wait")
        assert publish(404, version=1, key="new", snapshotId=new_id)["error"] == "not_found"
        assert publish()["replayed"]
        request("/", 200, b"<h1>Approved</h1>")
        message(2)
        report.update(sameNameReplacementDenied=True, independentAfterDelete=True, replayAfterDelete=True)
        invoke("app.deploy", name=site, version=1, key="local", entry="index.html",
               files={"index.html":"alternate"}, runtime="runc")
        assert status("app", site, 2, "active")["active"]["origin"] is None
        request("/", 200, b"alternate", 2)
        invoke("app.rollback", name=site, version=2, key="restore", target=1)
        restored = status("app", site, 3, "active")["active"]
        assert restored["origin"] == v1["origin"] and restored["sha256"] == v1["sha256"]
        request("/", 200, b"<h1>Approved</h1>", 3)
        message(3)
        report.update(rollbackWithoutOriginal=True)
        return report
    finally:
        for kind, name in [("app",site),("bot",bot)]:
            latest = invoke(kind+".get", (200,404), name=name)
            if "version" in latest:
                invoke(kind+".stop", name=name, version=latest["version"], confirm=name)
        info = invoke("computer.get", (200,404), computer=pc)
        if info.get("state") and info["state"] != "deleted":
            project("computer","delete",pc,"--confirm",pc,"--wait")
        run("project","revoke","local",other)
        wait_for_empty_cluster()


if __name__ == "__main__":
    import json
    print(json.dumps(exercise(), sort_keys=True))
