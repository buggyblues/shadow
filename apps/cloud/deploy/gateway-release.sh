#!/bin/sh
# Run at the deployment root with a reviewed Caddyfile on stdin. Tags
# for the unchanged services are pinned, preserving live connections.
set -eu
umask 077
base=${1:?Supply the current release tag}
hash=${2:?Supply the Caddyfile SHA-256}
case "$base" in release-*) ;; *) exit 2;;esac
case "$base" in *[!a-z0-9._-]*) exit 2;;esac
case "$hash" in *[!0-9a-f]*) exit 2;;esac
test "${#hash}" = 64
test "$(sed -n 's/^TAG=//p' .env)" = "$base"
from="releases/$base"
tag="$base-gw$(printf '%.10s' "$hash")"
to="releases/$tag"
config=$(mktemp ./.gateway.XXXXXX)
trap 'rm -f "$config"' EXIT
cat > "$config"
echo "$hash  $config" | sha256sum -c -
# A warmed replacement may have taken over either service. Do not
# route back to its stopped predecessor during a gateway-only rollout.
upstream=$(sed -nE 's/^  (creative(-[ab])?):$/\1/p' "$from/compose.yaml")
case "$upstream" in creative|creative-a|creative-b) ;; *) exit 2;;esac
test "$(sed -nE 's/^[[:space:]]*reverse_proxy (creative(-[ab])?):4010 .*/\1/p' "$config")" = "$upstream"
account=$(sed -nE 's/^  (accounts(-[ab])?):$/\1/p' "$from/compose.yaml")
case "$account" in accounts|accounts-a|accounts-b) ;; *) exit 2;;esac
for matcher in account services; do
  test "$(sed -nE "s/^[[:space:]]*reverse_proxy @$matcher (accounts(-[ab])?):3000$/\\1/p" "$config")" = "$account"
done
if grep -q '/data/hub-verification' "$from/gateway/Caddyfile"; then
  grep -q '/data/hub-verification' "$config"
fi
mkdir "$to" "$to/gateway"
cp "$from/gateway/Gateway.Dockerfile" "$to/gateway/"
cp "$from/build-release.sh" "$from/init-env.sh" "$to/"
mv "$config" "$to/gateway/Caddyfile"
caddy=$(sed -n 's/^caddy_image=//p' "$from/build-release.sh")
docker build --build-arg CADDY_IMAGE="$caddy" -t "ninoid-gateway:$tag" -f "$to/gateway/Gateway.Dockerfile" "$to/gateway"
sed -E 's#(image: ninoid-(accounts|creative):)\$\{TAG:\?\}#\1'"$base"'#' "$from/compose.yaml" > "$to/compose.yaml"
for name in accounts creative;do
  docker tag "ninoid-$name:$base" "ninoid-$name:$tag"
done
test "$(sed -n 's/^TAG=//p' .env)" = "$base"
sh activate.sh "$tag"
