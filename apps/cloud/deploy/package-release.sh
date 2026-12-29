#!/bin/sh
# Consume a verified, immutable image from the product publisher.
set -eu
umask 077
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
image=${1:?Supply a creative image ID}
test "${#image}" = 71 || exit 2
printf '%s\n' "$image" | grep -Eq '^sha256:[0-9a-f]{64}$' || exit 2
out=${2:?Supply a new release directory}
mkdir "$out"
cp "$here/compose.yaml" "$here/init-env.sh" "$here/build-release.sh" "$out/"
mkdir "$out/gateway"
cp "$here/Caddyfile" "$here/Gateway.Dockerfile" "$out/gateway/"
node "$here/release-slots.mjs" "$out" "${ACCOUNT_SLOT:-accounts}" "${CREATIVE_SLOT:-creative}"
# Docker COPY runs as root. Runtime content must be readable by node.
umask 022
node "$here/api-context.mjs" "$out/accounts"
printf '%s\n' "$image" > "$out/creative-image.id"
