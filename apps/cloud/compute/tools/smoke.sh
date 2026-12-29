#!/usr/bin/env bash
# Isolated, short native acceptance test. No existing cloud home is used.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
ctl="$root/cloud"
image=${1:-ninoid-guest:dev}
source "$root/tools/local-engine.sh"
"$ctl" --json preflight --runtime runc >&2
docker inspect --type image "$image" >/dev/null
unset NINOID_CLOUD_PROFILE
scratch=$(mktemp -d /tmp/ninoid-accept.XXXXXXXXXX)
export NINOID_CLOUD_HOME="$scratch/dev"
trap 'echo "Test interrupted. Inspect the isolated directory $scratch and use the documented test cleanup." >&2' ERR
"$ctl" init smoke 0 "$image" >&2
cp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/test-only"
"$ctl" up >&2
"$ctl" doctor >/dev/null
"$ctl" --json policy export | "$ctl" --json policy plan - |
  python3 -c 'import json,sys;r=json.load(sys.stdin);assert r["changes"]==[] and not r["applied"]'
"$ctl" -p demo --json computer options |
  python3 -c 'import json,sys;c=json.load(sys.stdin); assert c["remaining"]>0 and not c["paused"] and any(x["preset"]=="site" and x["initialFiles"]==["index.html"] and any(r["runtime"]=="runc" and r["free"] for r in x["choices"]) for x in c["items"])'
"$ctl" -p demo computer create sample --runtime runc --preset site --wait >/dev/null
printf 'Cloud smoke\n' | "$ctl" -p demo files put sample hello.txt - --key seed >/dev/null
pin=$("$ctl" --json -p demo snapshot create sample start |
  python3 -c 'import json,sys;print(json.load(sys.stdin)["snapshot"]["id"])')
"$ctl" -p demo computer sleep sample --wait >/dev/null
"$ctl" -p demo snapshot restore sample start --confirm start >/dev/null
"$ctl" -p demo computer start sample --wait >/dev/null
"$ctl" -p demo files get sample hello.txt "$scratch/reply" >/dev/null
cmp "$scratch/reply" <(printf 'Cloud smoke\n')
"$ctl" -p demo --json task run sample system.info --key sys |
  python3 -c 'import json,sys;r=json.load(sys.stdin)["result"]; assert r["uid"]=="1000" and r["cap"]=="0000000000000000" and not r["hasDocker"] and r["noNewPrivs"]=="1"'
demo=("$ctl" -p demo --json)
deploy=(--version 0 --key initial --runtime runc --wait)
# The default project can host either the editor or the release at this size.
"$ctl" -p demo computer sleep sample --wait >/dev/null
# Only index.html is selected. The release must not follow the source lifetime.
"${demo[@]}" app publish landing sample "$pin" index.html "${deploy[@]}" >/dev/null
"$ctl" -p demo computer delete sample --wait --confirm sample >/dev/null
"${demo[@]}" app request landing / |
  python3 -c 'import base64,json,sys;r=json.load(sys.stdin);assert r["status"]==200 and base64.b64decode(r["data"])==open(sys.argv[1],"rb").read()' "$root/examples/index.html"
"${demo[@]}" app request landing /hello.txt |
  python3 -c 'import json,sys;assert json.load(sys.stdin)["status"]==404'
"$ctl" --json fleet list --kind app |
  python3 -c 'import json,sys;r=json.load(sys.stdin)["items"];assert r and all(x["kind"]=="app" for x in r)'
"${demo[@]}" app stop landing --version 1 --confirm landing >/dev/null
for step in {1..120}; do
  if "$ctl" --json cluster status | python3 -c 'import json,sys;sys.exit(json.load(sys.stdin)["placed"]!=0)';then break;fi
  sleep .25
done
# With the originating computer deleted, deploy each product by itself.
"${demo[@]}" bot deploy notes "$root/examples/notes.py" "${deploy[@]}" >/dev/null
for key in one one two; do
  "${demo[@]}" bot send notes hello --session inbox --key "$key" --wait |
    python3 -c 'import json,sys;r=json.load(sys.stdin);assert r["reply"]==("#1 hello" if sys.argv[1]=="one" else "#2 hello")' "$key"
done
"${demo[@]}" app deploy site "$root/examples/index.html" "${deploy[@]}" >/dev/null
"${demo[@]}" app request site / |
  python3 -c 'import base64,json,sys;r=json.load(sys.stdin);assert r["status"]==200 and r["version"]==1 and base64.b64decode(r["data"])==open(sys.argv[1],"rb").read()' "$root/examples/index.html"
"${demo[@]}" bot stop notes --version 1 --confirm notes >/dev/null
"${demo[@]}" app stop site --version 1 --confirm site >/dev/null
for step in {1..120}; do
  if "$ctl" --json cluster status | python3 -c 'import json,sys;sys.exit(json.load(sys.stdin)["placed"]!=0)'; then break; fi
  sleep .25
done
"$ctl" --json cluster status | python3 -c 'import json,sys;assert json.load(sys.stdin)["placed"]==0'
"$ctl" --json usage --hourly-price 0.25 |
  python3 -c 'import json,sys;r=json.load(sys.stdin);assert r["allocatedNodeSeconds"]==r["busyNodeSeconds"]>0 and r["allocatedCost"]==r["busyNodeCost"]'
"$ctl" down
id=$(cat "$NINOID_CLOUD_HOME/instance")
bash "$root/tools/dispose-test.sh" --confirm "$id" >&2
cmp "$NINOID_CLOUD_HOME/instance" "$NINOID_CLOUD_HOME/disposed"
[[ $scratch =~ ^/tmp/ninoid-accept\.[[:alnum:]]{10}$ && -O $scratch && ! -L $scratch ]]
rm -r -- "$scratch"
echo '{"nativeRunc":true,"privatePolicy":true,"snapshotRoundtrip":true,"catalog":true,"selectedPublish":true,"guestRestrictions":true,"botState":true,"privateApp":true,"costConserved":true,"disposed":true}'
