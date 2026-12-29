"""Validate the exported protocol and its SDK surface. Read OpenAPI from stdin."""
import json
import re
import sys
from pathlib import Path

spec = json.load(sys.stdin)
assert spec["openapi"] == "3.1.0"
rpc = spec["paths"]["/api/compute/v1/request"]["post"]
assert rpc["security"] == [{"computeBearer": []}]
assert {"200", "400", "403", "404", "409", "413", "415", "429", "503"} == set(rpc["responses"])
schemas = spec["components"]["schemas"]
mapping = schemas["Request"]["discriminator"]["mapping"]
assert len(mapping) == len(schemas["Request"]["oneOf"])
for op, ref in mapping.items():
    schema = schemas[ref.split("/")[-1]]
    assert schema["properties"]["op"]["const"] == op
    assert schema["x-compute-response"] in schemas
    assert not {"token", "password", "command", "image", "mount"} & set(schema["properties"])
    assert "op" in schema["required"] and set(schema["required"]) <= set(schema["properties"])

sdk = Path(__file__).resolve().parents[4] / "packages/sdk/src/compute.ts"
if sdk.exists():
    code = sdk.read_text()
    commands = code.split("export type ComputeRequest =")[1].split("export class ComputeError")[0]
    # Limit the extraction to op values, ignoring type lookups like Session['mode'].
    discriminants = re.findall(r"\bop:\s*((?:\s*\|?\s*'[a-z.]+')+)", commands)
    variants = set(re.findall(r"'([a-z]+(?:\.[a-z]+)?)'", " ".join(discriminants)))
    assert variants == set(mapping), sorted(variants ^ set(mapping))
    def literals(name):
        declaration = code.split("export type " + name + " =", 1)[1].split("export ", 1)[0]
        return set(re.findall(r"'([a-z.]+)'", declaration))
    assert literals("ComputeTool") == set(schemas["Request_task_submit"]["properties"]["tool"]["enum"])
    presets = set(schemas["Request_computer_create"]["properties"]["preset"]["enum"])
    assert literals("ComputerPreset") == presets
    python = sdk.parents[2] / "sdk-python/shadowob_sdk/compute.py"
    python_decl = python.read_text().split("ComputerPreset = Literal[", 1)[1].split("]", 1)[0]
    assert set(re.findall(r'"([a-z]+)"', python_decl)) == presets
    web = Path(__file__).resolve().parents[1] / "web"
    assert set(re.findall(r"^  \['([a-z]+)', \[", (web / "computers.js").read_text(), re.MULTILINE)) == presets
    import xml.etree.ElementTree as ET
    icons = ET.parse(web / "scenes.svg").findall("{http://www.w3.org/2000/svg}symbol")
    assert {icon.attrib["id"] for icon in icons} == (presets - {"custom"}) | {"mac", "windows"}
try:
    from jsonschema import Draft202012Validator, ValidationError
except ImportError:
    print("Schema and SDK references checked. Install jsonschema to validate example requests.")
else:
    for entry in schemas.values():
        Draft202012Validator.check_schema(entry)
    validator = Draft202012Validator({"components": spec["components"], "$ref": "#/components/schemas/Request"})
    document={"version":1,"cluster":"vm","clusterId":"unique","limit":64,
              "nodes":[{"node":"vm1","slots":2}],"tenants":[],"projects":[]}
    for valid in [
        {"op":"session.open","computer":"desk","mode":"ssh"},
        {"op":"computer.select","context":"agent-1","tool":"system.info"},
        {"op":"computer.bind","context":"agent-1","computer":"desk","tool":"file.list"},
        {"op":"task.dispatch","context":"agent-1","key":"run-01","tool":"file.list"},
        {"op":"computer.resize","computer":"desk","cpu":750,"mem":384,"storageMiB":16,"version":1,"offerVersion":0},
        {"op":"computer.autosave","computer":"desk","everySeconds":60,"version":1},
        {"op":"computer.restart","computer":"desk","generation":1},
        {"op":"computer.options"},
        {"op":"cluster.offer","region":"lab-a","version":2,"rates":{"currency":"CNY","vcpu":8000000,"memoryGib":5000000,"storageGib":50000}},
        {"op":"cluster.offer","region":"lab-a","version":3,"rates":None},
        {"op":"computer.quote","os":"linux","region":"lab-a","preset":"terminal","storageMiB":16,"offerVersion":2},
        {"op":"computer.picker","context":"a","tool":"file.list"},
        {"op":"computer.plan","context":"a","purpose":"automation"},
        {"op":"computer.approve","context":"a","confirm":"pc","proposal":"1"*32,"maxMonthlyMicros":1234,"currency":"USD"},
        {"op":"computer.approve","context":"a","confirm":"pc","proposal":"1"*32,"acceptUnpriced":True},
        {"op":"computer.create","computer":"desk","preset":"desktop"},
        {"op":"usage","kind":"bot"},
        {"op":"fleet.list","kind":"app"},
        {"op":"session.open","computer":"scene","mode":"terminal"},
        {"op":"session.discard","computer":"scene","confirm":"scene"},
        {"op":"app.deploy","name":"garden","entry":"index.html","version":0,"files":{"index.html":"<h1>Home</h1>"},"key":"v1"},
        {"op":"app.request","name":"garden","path":"/"},
        {"op":"endpoint.issue","kind":"app","host":"app.example.test","name":"garden","digest":"a"*64,"ttl":60,"allowWrite":True},
        {"op":"endpoint.list"},
        {"op":"endpoint.revoke","id":42},
        {"op":"endpoint.fetch","host":"app.example.test","name":"garden","path":"/index.html"},
        {"op":"endpoint.event","host":"bot.example.test","name":"worker","key":"incoming","session":"first","text":"hello","observeMs":900},
        {"op":"app.publish","name":"site","entry":"index.html","computer":"edit","snapshotId":"ab12cd00-9777-47a8-8877-0f5a2d26976e","include":["styles.css"],"key":"v1","version":0},
        {"op":"bot.send","name":"assistant","session":"first","text":"hi","key":"once"},
        {"op":"policy.plan","policy":document},
        {"op":"policy.apply","policy":document,"confirm":"8"*64},
        {"op": "artifact.approve", "id": 2, "sha256": "a"*64},
        {"op": "artifact.list", "status": "pending", "after": 0},
        {"op": "task.submit", "computer": "scene", "tool": "file.list", "key": "job-1"},
        {"op": "node.put", "node": "gpu", "tenant": "local", "digest": "8"*64, "runtimes": ["runc"]},
        {"op": "node.put", "node": "cpu", "sharedPreview": True, "digest": "8"*64, "runtimes": ["systrap"]},
        {"op": "fleet.sleep", "node": "gpu", "id": 1, "generation": 2, "confirm": 1},
        {"op": "tenant.put", "tenant": "studio", "weight": 2, "reservedPending": 4},
        {"op": "usage", "hourlyPrice": "0.025"},
        {"op": "asset.read", "computer": "pc", "asset": "a", "upload": 1, "offset": 65536},
    ]:
        validator.validate(valid)
    for invalid in [
        {"op":"session.open","computer":"desk","mode":"ssh","columns":80},
        {"op":"computer.bind","context":"agent-1","tool":"file.list","force":True},
        {"op":"computer.unbind","context":"agent-1"},
        {"op":"task.dispatch","context":"agent-1","key":"run-01","tool":"shell"},
        {"op":"computer.resize","computer":"desk","cpu":500,"mem":64,"storageMiB":16,"version":1},
        {"op":"computer.restart","computer":"desk"},
        {"op":"computer.restart","computer":"desk","generation":1,"force":True},
        {"op":"computer.picker","context":"a","tool":"file.put"},
        {"op":"computer.picker","context":"a","tool":"file.list","actor":1},
        {"op":"computer.plan","context":"a","purpose":"unknown"},
        {"op":"computer.plan","context":"a","purpose":"python","_create":{}},
        {"op":"computer.approve","context":"a","confirm":"pc","proposal":"1"*32,"currency":"EUR"},
        {"op":"computer.approve","context":"a","confirm":"pc","proposal":"1"*32,"maxMonthlyMicros":1234,"currency":"EUR","acceptUnpriced":True},
        {"op":"computer.create","computer":"desk","storageMiB":7},
        {"op":"computer.quote","os":"windows"},
        {"op":"cluster.offer","region":"lab-b","version":3,"rates":{"currency":"usd"}},
        {"op":"computer.quote","storageMiB":64,"cpu":4500},
        {"op":"bot.publish","computer":"edit","name":"notes","entry":"bot.py","snapshotId":"draft","key":"v1","version":0},
        {"op":"app.publish","name":"site","entry":"index.html","computer":"edit","snapshotId":"ab12cd00-9777-47a8-8877-0f5a2d26976e","files":{"index.html":"no"},"key":"v1","version":0},
        {"op":"computer.create","computer":"desk","preset":"unknown"},
        {"op":"computer.create","computer":"desk","_initial":{}},
        {"op":"usage","kind":"other"},
        {"op":"session.open","computer":"scene","mode":"root"},
        {"op":"session.open","computer":"scene","mode":"terminal","columns":65535},
        {"op":"session.open","computer":"scene","mode":"desktop","columns":44},
        {"op":"session.discard","computer":"scene"},
        {"op":"app.deploy","name":"bad.name","entry":"index.html","version":0,"files":{"index.html":"home"},"key":"v1"},
        {"op":"app.request","name":"garden","path":"//somewhere"},
        {"op":"endpoint.issue","kind":"bot","host":"bot.example.test","name":"messages","digest":"b"*64,"ttl":60,"allowWrite":True},
        {"op":"endpoint.issue","kind":"app","host":"*.example.test","name":"garden","digest":"b"*64,"ttl":3600},
        {"op":"endpoint.fetch","host":"app.example.test","name":"garden","url":"https://elsewhere.example.test"},
        {"op":"endpoint.event","host":"bot.example.test","name":"worker","key":"incoming","session":"first","text":"hello","observeMs":2000},
        {"op":"bot.send","name":"assistant","text":"hello","key":"twice"},
        {"op":"policy.plan","policy":dict(document,token="bad")},
        {"op":"policy.apply","policy":document},
        {"op": "artifact.list", "status": "inactive"},
        {"op": "artifact.approve", "id": 2, "sha256": "bad"},
        {"op": "artifact.remove", "id": 2, "sha256": "a"*64},
        {"op": "task.submit", "computer": "scene", "tool": "file.list"},
        {"op": "task.submit", "computer": "scene", "key": "job-1", "tool": "unregistered"},
        {"op": "node.put", "node": "gpu", "runtimes": ["runc"], "digest": "0"*64},
        {"op": "fleet.sleep", "node": "gpu", "id": 1, "confirm": 1},
        {"op": "asset.read", "computer": "pc", "asset": "a", "upload": 1, "offset": 4},
        {"op": "project.issue", "tenant": "t", "project": "p", "digest": "8"*64, "ttl": 5},
        {"op": "computer.create", "computer": "pc", "cpu": 15000},
        {"op":"computer.autosave","computer":"desk","everySeconds":1,"version":1},
        {"op":"computer.autosave","computer":"desk","everySeconds":60,"version":1,"actor":"elsewhere"},
    ]:
        try:
            validator.validate(invalid)
        except ValidationError:
            continue
        raise AssertionError(invalid["op"])
    print(f'Validated {len(mapping)} OpenAPI variants and example requests')
