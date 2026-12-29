#!/bin/sh
# Run in a release directory on the target host. No registry uploads.
set -eu
umask 077
tag=${1:?Supply an immutable release tag}
case "$tag" in *[!a-z0-9._-]*|'') exit 2;;esac
node_image=node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
caddy_image=caddy@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
docker build --build-arg NODE_IMAGE="$node_image" -t "ninoid-accounts:$tag" ./accounts > account-build.log 2>&1 || { tail -n 24 account-build.log; exit 1; }
docker build --build-arg CADDY_IMAGE="$caddy_image" -t "ninoid-gateway:$tag" -f ./gateway/Gateway.Dockerfile ./gateway > gateway-build.log 2>&1 || { tail -n 24 gateway-build.log; exit 1; }
image=$(cat creative-image.id)
test "${#image}" = 71 || exit 2
printf '%s\n' "$image" | grep -Eq '^sha256:[0-9a-f]{64}$' || exit 2
test "$(docker image inspect --format '{{.Id}}' "$image")" = "$image"
docker tag "$image" "ninoid-creative:$tag"
for image in accounts gateway creative; do
  docker image inspect "ninoid-$image:$tag" --format '{{.Id}} {{.Architecture}} {{.Size}}'
done
