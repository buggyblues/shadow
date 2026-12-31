#!/usr/bin/env bash
# Trusted fixture only, never run in a real cluster home.
set -euo pipefail
source "$(dirname "$0")/local-engine.sh"
umask 077
root=$(cd "$(dirname "$0")/.." && pwd -P)
state=${NINOID_CLOUD_HOME:?select a new, absolute path}
bin=${NINOID_CLOUD_BIN:-"${CARGO_TARGET_DIR:-$root/target}/release/ninoid-cloud"}
guest=${NINOID_GUEST:-"$(dirname "$bin")/ninoid-guest"}
[[ -x "$bin" && -x "$guest" ]]
if [[ ! -e "$state" ]];then
  bash "$root/tools/bootstrap.sh" p7
  id=$(cat "$state/instance")
  label="sp7-${id#nc-}"
  bash "$root/tools/prepare-lab.sh" "$label" "$guest" >&2
  image=$(docker image inspect "$label:runner" -f '{{.Id}}')
  [[ "$image" =~ ^sha256:[0-9a-f]{64}$ ]]
  for key in node alpha beta;do openssl rand -hex 32 >"$state/$key.token";done
  printf '{"instance":"%s","name":"vm1","image":"%s","driver":"p7-lab","fixture_label":"%s","runtimes":["runc","systrap"],"cpu":2000,"mem":576,"slots":4}\n' \
    "$id" "$image" "$label" >"$state/node.json"
  cp "$state/instance" "$state/fixture-only"
fi
cmp "$state/instance" "$state/fixture-only"
[[ $(cat "$state/cluster") == p7 ]]
bash "$root/tools/db.sh" start
if [[ $# -eq 0 ]];then set -- lifecycle fair runc systrap fault mixed reversed;fi
for test in "$@";do
  case "$test" in lifecycle|fair|runc|systrap|fault|mixed|reversed|live|swap|assets|artifacts|meter|saturated|shared|reserve|retry|retry-swap|backoff|backoff-swap) ;; *) echo "Unknown plan" >&2;exit 2;;esac
  if [[ "$test" = shared ]];then
    NINOID_P7_SHARED_WSS=1 "$bin" --home "$state" bench "$test"
  else
    NINOID_P7_SHARED_WSS=0 "$bin" --home "$state" bench "$test"
  fi
done
