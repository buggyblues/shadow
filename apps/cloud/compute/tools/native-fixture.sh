#!/usr/bin/env bash
# Only export the inner rootfs of the pinned P7 test image. Never run it as a host tool.
set -euo pipefail
source "$(dirname "$0")/local-engine.sh"
umask 077
h=${NINOID_CLOUD_HOME:?select the prepared P7 fixture}
cmp -s "$h/instance" "$h/fixture-only"
id=$(cat "$h/instance")
[[ $id =~ ^nc-[a-f0-9]{20}$ && $(cat "$h/cluster") = p7 ]]
read -r label image < <(python3 - "$h/node.json" <<'PY'
import sys,json
node=json.load(open(sys.argv[1]))
assert node["driver"]=="p7-lab"
print(node["fixture_label"],node["image"])
PY
)
[[ $label =~ ^sp7-[a-z0-9]+$ && $image =~ ^sha256:[a-f0-9]{64}$ ]]
[[ $(docker image inspect "$image" --format '{{index .Config.Labels "shadow.p7"}}') == "$label" ]]
name="$id-fixture-export"
tag="$id-guest-test:dev"
if docker image inspect "$tag" >/dev/null 2>&1;then echo 'Fixture tag already exists' >&2;exit 1;fi
cid=$(docker create --name "$name" --network none --label "ninoid.export=$id" "$image" /bin/true)
[[ $cid =~ ^[a-f0-9]{64}$ ]]
trap 'docker rm "$cid" >/dev/null' EXIT
docker cp "$cid:/bundle/rootfs/." - | docker import \
  --change "LABEL ninoid.test-guest=$id" --change 'USER 1000:1000' \
  --change 'WORKDIR /tmp' --change 'ENTRYPOINT ["/ninoid-guest"]' - "$tag" >&2
docker image inspect "$tag" --format '{{.Id}}'
