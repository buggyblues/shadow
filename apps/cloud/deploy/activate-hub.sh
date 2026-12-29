#!/bin/sh
# Finish a two-step migration after Hub is reachable over public HTTPS.
set -eu
umask 077
exec 9>activate.lock
flock -n 9
account=$(sed -nE 's/^  (accounts(-[ab])?):$/\1/p' compose.yaml)
case "$account" in accounts|accounts-a|accounts-b) ;; *) exit 2;;esac
origin=$(sed -n 's/^HUB_HOST=//p' .env)
case "$origin" in ''|*[!a-zA-Z0-9.-]*) exit 2;;esac
for route in / /api/auth/methods /health /health/ready; do
  code=$(curl --max-time 20 -fsS "https://$origin$route" -o /dev/null -w '%{http_code}')
  test "$code" = 200
done
next=$(mktemp ./.hub.next.XXXXXX)
previous=$(mktemp ./.hub.old.XXXXXX)
trap 'rm -f "$previous" "$next"' EXIT
cp .env "$previous"
sed '/^COMMUNITY_MODE=/d; /^ADDITIONAL_ORIGINS=,https:\/\/community.ninoid.com$/d' .env > "$next"
apply(){
 docker compose -p ninoid --env-file .env -f compose.yaml up --no-deps --pull never -d --wait --wait-timeout 120 "$1"
}
mv "$next" .env
# Redirect before removing the alias in the identity service.
if ! apply gateway || ! apply "$account"; then
 mv "$previous" .env
 apply "$account"
 apply gateway
 exit 1
fi
