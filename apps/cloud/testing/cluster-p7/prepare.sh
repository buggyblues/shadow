#!/bin/bash
set -euo pipefail
# Run in a fresh private copy on an isolated benchmark VM.
name=${1:?unique sp7- prefix}
[[ $name =~ ^sp7-[a-z0-9]+$ ]]
! docker image inspect "$name:runner" >/dev/null 2>&1 || exit 1
[[ ! -e bin && ! -e deb-runc ]]
mkdir bin
url=https://storage.googleapis.com/gvisor/releases/release/20261226.0/x86_64
curl -fsSL "$url/gvisor.tar.zstd" -o gvisor.tar.zstd
echo 'e6dac9fa577727c787cdbc8bfa720e186acd1e2a3f5c7772bacff555d5b92c1ebda102de45f68f252341e80b04f6086ae5a8ec2a8d5da84763628f833738850c  gvisor.tar.zstd' | sha512sum -c -
tar xf gvisor.tar.zstd -C bin runsc gvisor-bin
image=$(docker image inspect node:24-bookworm-slim --format '{{.Id}}')
docker run -d --name "$name-guest" --label shadow.p7="$name" --cpus=.65 --memory=480m --memory-swap=480m --pids-limit=100 "$image" sleep 1800 >/dev/null
docker exec "$name-guest" sh -ec 'apt-get update >/dev/null; DEBIAN_FRONTEND=noninteractive apt-get install --no-install-recommends -y git ripgrep ffmpeg >/dev/null; apt-get clean'
docker cp agent.sh "$name-guest:/agent.sh"
docker run -d --name "$name-pack" --network none --label shadow.p7="$name" --cpus=.5 --memory=192m "$image" sleep 1500 >/dev/null
docker exec "$name-pack" mkdir -p /bundle/rootfs
docker cp bin "$name-pack:/tools"
docker cp config.json "$name-pack:/bundle/config.json"
docker export "$name-guest"|docker cp - "$name-pack:/bundle/rootfs"
docker exec "$name-guest" sh -ec 'cd /tmp; apt-get download runc; dpkg-deb -x runc*.deb /tmp/rt'
docker cp "$name-guest:/tmp/rt/usr/sbin/runc" deb-runc
docker cp deb-runc "$name-pack:/tools/runc"
docker exec "$name-pack" /tools/runc --version
docker exec "$name-pack" /tools/runsc --version
docker commit "$name-pack" "$name:runner"
docker rm -f "$name-pack" "$name-guest" >/dev/null
