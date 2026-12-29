#!/bin/bash
set -euo pipefail
umask 077
binary=$(realpath "${1:?executable}")
pg=${2:?postgres 18 image id}
work=$(mktemp -d /tmp/cluster-lab.XXXXXXXX)
cd "$work"
id=lab-$(openssl rand -hex 8)
cleanup(){
  set +e
  for f in controller.pid scheduler.pid node.pid;do
    if [[ -s "$f" ]];then
      pid=$(cat "$f")
      if [[ $(readlink "/proc/$pid/cwd") == "$work" && $(readlink "/proc/$pid/exe") == "$binary" ]];then kill "$pid"; fi
    fi
  done
  if [[ -n "${dbid:-}" ]];then docker stop -t 5 "$dbid" >/dev/null;fi
  for cid in $(docker ps -aq --no-trunc --filter "label=shadow.lab=$id");do docker rm -f "$cid" >/dev/null;done
  if [[ -n $(docker ps -aq --filter "label=shadow.lab=$id") ]];then echo "cleanup incomplete $id" >&2;exit 1;fi
  if [[ ! -e PASS ]];then tail -n 8 ./*.log >&2;fi
  rm -f -- ./*.token ./*.der ./*.pem ./*.pid ./*.log scheduler.sock address address.tmp image run PASS
  rmdir pg "$work" || exit 1
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
echo "$id" >run
docker image inspect node:24-alpine --format '{{.Id}}' >image
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 1 -subj /CN=localhost -addext 'subjectAltName=DNS:localhost' -addext 'basicConstraints=critical,CA:FALSE' -keyout key.pem -outform DER -out cert.der 2>/dev/null
openssl pkcs8 -topk8 -nocrypt -in key.pem -outform DER -out key.der
for n in node 1-1 1-2 2-1 2-2;do openssl rand -hex 32 >"$n.token";done
mkdir pg
dbid=$(docker run --pull=never --network none --label "shadow.lab=$id" --memory=256m --cpus=0.6 --pids-limit=64 \
  --tmpfs /var/lib/postgresql:rw,size=128m -v "$work/pg:/var/run/postgresql" -e POSTGRES_HOST_AUTH_METHOD=trust \
  -d "$pg" -c listen_addresses='' -c shared_buffers=16MB)
for i in {1..100};do
  if [[ -S pg/.s.PGSQL.5432 ]] && docker exec "$dbid" sh -c 'test "$(cat /proc/1/comm)" = postgres' && "$binary" init 2>init.log;then
    case "${3:-bench}" in
      serve) "$binary" serve ;;
      smoke) timeout 45 "$binary" smoke ;;
      bench) timeout 160 "$binary" bench ;;
      *) exit 2 ;;
    esac
    touch PASS
    exit 0
  fi
  sleep 0.3
done
exit 1
