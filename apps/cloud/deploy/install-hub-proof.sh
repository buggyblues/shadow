#!/bin/sh
# Install the public Google HTML proof on just this deployment's Hub.
# Supply the basename as the first argument and the downloaded file on stdin.
# The optional second argument is the local test gateway container name.
set -eu
name=${1:?Supply the downloaded Google HTML basename}
gateway=${2:-ninoid-gateway-1}
case "$name" in *[!a-z0-9.]*|'') exit 2;; esac
printf '%s\n' "$name" | grep -Eq '^google[0-9a-f]{16}[.]html$' || exit 2
docker exec -i "$gateway" sh -eu -c '
  name=$1
  expected="google-site-verification: $name"
  umask 022
  mkdir -p /data/hub-verification
  cd /data/hub-verification
  test ! -L "$name"
  tmp=$(mktemp .proof.XXXXXX)
  trap '\''rm -f "$tmp"'\'' EXIT
  head -c "$(( ${#expected} + 1 ))" >"$tmp"
  test "$(wc -c <"$tmp")" -eq "${#expected}"
  test "$(cat "$tmp")" = "$expected"
  chmod 644 "$tmp"
  if test -e "$name"; then
    cmp "$tmp" "$name"
  else
    ln "$tmp" "$name"
  fi
' sh "$name"
