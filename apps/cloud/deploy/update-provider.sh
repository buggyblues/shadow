#!/bin/sh
# Set one server-side OAuth client. Supply its ID and secret on separate
# stdin lines over SSH. Nothing sensitive goes in argv or service logs.
set -eu
umask 077
case "${1:-}" in
  google) prefix=GOOGLE ;;
  github) prefix=GITHUB ;;
  *) exit 2 ;;
esac
test -f .env && test -f oauth.env && test -f compose.yaml
exec 9>activate.lock
flock -w 30 9
account=$(sed -nE 's/^  (accounts(-[ab])?):$/\1/p' compose.yaml)
case "$account" in accounts|accounts-a|accounts-b) ;; *) exit 2;;esac
IFS= read -r identifier
IFS= read -r secret
if IFS= read -r extra; then exit 2; fi
case "$identifier" in ''|*[!A-Za-z0-9._-]*) exit 2 ;; esac
case "$secret" in ''|*[!A-Za-z0-9._-]*) exit 2 ;; esac
test "${#identifier}" -ge 8 && test "${#identifier}" -le 256 || exit 2
test "${#secret}" -ge 16 && test "${#secret}" -le 512 || exit 2
next=$(mktemp ./.oauth.next.XXXXXX)
backup=$(mktemp ./.oauth.previous.XXXXXX)
trap 'rm -f "$next" "$backup"' EXIT
cp oauth.env "$backup"
sed -e "/^${prefix}_CLIENT_ID=/d" -e "/^${prefix}_CLIENT_SECRET=/d" "$backup" > "$next"
printf '%s_CLIENT_ID=%s\n%s_CLIENT_SECRET=%s\n' "$prefix" "$identifier" "$prefix" "$secret" >> "$next"
unset identifier secret
mv "$next" oauth.env
activate(){
  docker compose -p ninoid --env-file .env -f compose.yaml up --no-deps --pull never -d --wait --wait-timeout 90 "$account"
}
if ! activate; then
  mv "$backup" oauth.env
  activate
  exit 1
fi
printf '%s client loaded.\n' "$prefix"
