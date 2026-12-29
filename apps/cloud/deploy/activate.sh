#!/bin/sh
# Execute on the target, with the deployment root as working directory.
set -eu
umask 077
tag=${1:?Supply the release tag}
case "$tag" in *[!a-z0-9._-]*|'') exit 2;;esac
root=$(pwd)
release="$root/releases/$tag"
test -f "$release/compose.yaml"
exec 9>activate.lock
flock -n 9
for part in gateway accounts creative; do
  docker image inspect "ninoid-$part:$tag" --format '{{.Id}}'
done
test -e .env || sh "$release/init-env.sh" production
test -f oauth.env
previous=$(sed -n 's/^TAG=//p' .env)
run(){
  revision=$1
  shift
  TAG="$revision" docker compose --project-directory "$root" --env-file "$root/.env" -p ninoid -f "$root/releases/$revision/compose.yaml" "$@"
}
run "$tag" config --quiet
if ! run "$tag" up -d --pull never --wait --wait-timeout 360; then
  if [ -f "releases/$previous/compose.yaml" ] && [ "$tag" != "$previous" ]; then
    run "$previous" up -d --pull never --wait --wait-timeout 360
  fi
  exit 1
fi
cp "$release/compose.yaml" .compose.next
sed "s/^TAG=.*/TAG=$tag/" .env > .env.next
mv .compose.next compose.yaml
mv .env.next .env
if [ -f "releases/$previous/compose.yaml" ] && [ "$previous" != "$tag" ]; then printf '%s\n' "$previous" > previous-tag; fi
run "$tag" ps
