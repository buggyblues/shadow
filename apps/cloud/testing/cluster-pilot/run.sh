#!/bin/sh
set -eu
bin=${1:?path to cluster-pilot}
pg=${2:?local PostgreSQL 18 image id}
id=sp4-$(od -An -N6 -tx1 /dev/urandom | tr -d ' ')
label=shadow.pilot=$id
cleanup(){
  for cid in $(docker ps -aq --no-trunc --filter "label=$label"); do
    docker rm -f "$cid" >/dev/null
  done
  test -z "$(docker ps -aq --filter "label=$label")"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
docker run --pull=never --name "$id-pg" --label "$label" --network none \
  --memory 256m --cpus 0.5 --pids-limit 64 --tmpfs /var/lib/postgresql:rw,size=128m \
  -e POSTGRES_HOST_AUTH_METHOD=trust -d "$pg" -c listen_addresses='' -c shared_buffers=16MB >/dev/null
for n in $(seq 1 30); do
  if docker exec "$id-pg" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres' >/dev/null; then
    timeout 60 "$bin" "$id" run
    exit 0
  fi
  sleep 1
done
docker logs --tail 12 "$id-pg" >&2
exit 1
