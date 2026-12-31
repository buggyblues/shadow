#!/usr/bin/env bash
# Recover only into a new home. This leaves the original test cluster offline.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
home=${NINOID_CLOUD_HOME:?}
cmp "$home/instance" "$home/test-only"
restore=${1:?absolute path to new recovery home}
backup=${2:?absolute path to new backup file}
[[ $restore = /* && ! -e $restore && $backup = /* && ! -e $backup ]]
image=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["image"])' "$home/node.json")
profile="restore-$(openssl rand -hex 4)"
./cloud up >/dev/null
./cloud cluster limit 47 >/dev/null
./cloud tenant put restore-check --pending 3 --reserved-pending 2 >/dev/null
./cloud -p demo computer create "$profile" --runtime runc --wait >/dev/null
printf '%s' "$profile" | ./cloud -p demo files put "$profile" version - --key "$profile" >/dev/null
./cloud -p demo snapshot create "$profile" bak >/dev/null
./cloud -p demo computer sleep "$profile" --wait >/dev/null
./cloud down
./cloud backup "$backup" >&2
export NINOID_CLOUD_HOME=$restore
./cloud restore "$backup" >&2
./cloud up >/dev/null
./cloud --json cluster status | python3 -c 'import json,sys;x=json.load(sys.stdin);assert x["paused"] and x["nodes"]==0 and x["placed"]==0 and x["queue_cap"]==47 and x["reservedQueue"]>=2'
./cloud --json project list | python3 -c 'import json,sys;x=json.load(sys.stdin);assert x["items"] and not any(p["enabled"] for p in x["items"])'
./cloud nodes put vm1 --rotate --tenant local --pool private --runtimes runc >/dev/null
./cloud nodes resume vm1 >/dev/null
./cloud project issue local demo --save demo >/dev/null
./cloud service configure-node vm1 --image "$image" --runtimes runc >/dev/null
./cloud down
./cloud up >/dev/null
./cloud doctor >/dev/null
./cloud cluster resume >/dev/null
./cloud -p demo snapshot restore "$profile" bak --confirm bak >/dev/null
./cloud -p demo computer start "$profile" --wait >/dev/null
./cloud -p demo files get "$profile" version "$restore/checksum" >/dev/null
cmp "$restore/checksum" <(printf '%s' "$profile")
./cloud -p demo computer delete "$profile" --confirm "$profile" --wait >/dev/null
./cloud down
echo '{"backup":true,"restorePaused":true,"queuePolicyRestored":true,"credentialsDisabled":true,"reEnrolled":true,"verifiedFile":true,"snapshotRestored":true}'
