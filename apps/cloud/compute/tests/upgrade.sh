#!/usr/bin/env bash
# Exercise the offline updater on a drained, disposable cluster only.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
h=${NINOID_CLOUD_HOME:?}
cmp "$h/instance" "$h/test-only"
incompatible=${1:?local trusted image with an incompatible guest}
candidate=${2:?replacement guest image}
old_id(){ python3 -c 'import sys,json;print(json.load(open(sys.argv[1]))["image"])' "$h/node.json"; }
old=$(old_id)
next=$(docker image inspect "$candidate" --format '{{.Id}}')
[[ $old != "$next" ]]
if ./cloud upgrade-image "$next" "$candidate" >/dev/null 2>&1;then exit 1;fi
[[ $(old_id) == "$old" ]]
if ./cloud upgrade-image "$old" "$incompatible" >/dev/null 2>&1;then exit 1;fi
[[ $(old_id) == "$old" ]]
[[ -z $(docker ps -a -q --filter "label=ninoid.compute=$(cat "$h/instance")" --filter label=ninoid.node) ]]
./cloud upgrade-image "$old" "$candidate" | python3 -c 'import json,sys; v=json.load(sys.stdin); assert v["updated"] and "media.thumbnail" in v["capabilities"][0]["tools"]'
[[ $(old_id) == "$next" ]]
./cloud up >/dev/null
if ./cloud upgrade-image "$next" "$candidate" >/dev/null 2>&1;then exit 1;fi
./cloud nodes resume vm1 >/dev/null
./cloud doctor >/dev/null
echo '{"stalePinDenied":true,"incompatibleDenied":true,"probeRemoved":true,"validatedUpdate":true,"liveChangeDenied":true,"resumed":true}'
