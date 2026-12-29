#!/usr/bin/env bash
# Assemble a private, throwaway reproduction of the P7 fixture with a Rust guest.
set -euo pipefail
source "$(dirname "$0")/local-engine.sh"
id=${1:?unique sp7- prefix}
guest=$(realpath "${2:?Linux guest binary}")
p7=$(realpath "${3:-$(dirname "$0")/../../testing/cluster-p7}")
[[ "$id" =~ ^sp7-[a-z0-9]+$ && -x "$guest" ]]
scratch=$(mktemp -d)
cleanup() {
  for c in "$id-guest" "$id-pack";do
    if [[ $(docker inspect -f '{{index .Config.Labels "shadow.p7"}}' "$c" 2>/dev/null || true) == "$id" ]];then docker rm -f "$c" >/dev/null;fi
  done
  rm -rf -- "$scratch"
}
trap cleanup EXIT
cd "$scratch"
cp "$p7/agent.sh" .
# Reuse the pinned digest, versions, network policy and image build path from P7.
python3 - "$p7" <<'PY'
import json,sys
from pathlib import Path
src=Path(sys.argv[1])
spec=json.loads((src/'config.json').read_text())
assert spec["process"]["args"]==["/bin/bash","/agent.sh"]
spec["process"]["args"]=["/ninoid-guest"]
Path("config.json").write_text(json.dumps(spec))
s=(src/"prepare.sh").read_text()
marker='docker cp agent.sh "$name-guest:/agent.sh"'
assert s.count(marker)==1
Path("prepare.sh").write_text(s.replace(marker,marker+'\ndocker cp "$NINOID_GUEST" "$name-guest:/ninoid-guest"'))
PY
NINOID_GUEST="$guest" bash prepare.sh "$id"
docker image inspect "$id:runner" --format '{{.Id}}'
