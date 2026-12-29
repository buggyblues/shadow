#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/local-engine.sh"
umask 077
cd "${NINOID_CLOUD_HOME:?}"
[[ ! -e disposed ]] || { echo 'This disposable cluster has been retired' >&2; exit 1; }
if [[ -e database.cluster || -L database.cluster || -e database.json || -L database.json ]];then
  echo 'Managed database. Local database lifecycle operations are disabled.' >&2
  exit 1
fi
id=$(cat instance)
[[ $id =~ ^nc-[a-f0-9]{20}$ ]]
db="$id-db"
volume="$id-data"
owner(){ [[ $(docker inspect --type container -f '{{index .Config.Labels "ninoid.compute"}}' "$db") == "$id" ]]; }
case ${1:-start} in
 start)
   if docker inspect --type container "$db" >/dev/null 2>&1;then
     owner
     docker start "$db" >/dev/null
   else
     if docker volume inspect "$volume" >/dev/null 2>&1;then
       [[ $(docker volume inspect "$volume" -f '{{index .Labels "ninoid.compute"}}') == "$id" ]]
     else
       docker volume create --label "ninoid.compute=$id" "$volume" >/dev/null
     fi
     # PostgreSQL 18 initializes a data volume under /var/lib/postgresql.
     # Workloads never receive this volume, credentials, or the socket.
     install -m 0444 postgres.password postgres.init
     docker run --name "$db" --label "ninoid.compute=$id" --network none --memory=256m --memory-swap=256m --cpus=.6 --pids-limit=80 \
        --mount "type=volume,source=$volume,target=/var/lib/postgresql" \
        --mount "type=bind,source=$PWD/pg,target=/var/run/postgresql" \
        --mount "type=bind,source=$PWD/postgres.init,target=/run/pgpass,readonly" \
        -e POSTGRES_PASSWORD_FILE=/run/pgpass -e POSTGRES_INITDB_ARGS='--auth-local=scram-sha-256 --auth-host=scram-sha-256' \
        -d "${NINOID_PG_IMAGE:-postgres:18}" -c listen_addresses='' -c shared_buffers=16MB -c log_parameter_max_length_on_error=0 >/dev/null
   fi
   for i in {1..120};do
     if [[ -S pg/.s.PGSQL.5432 ]] && docker exec "$db" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -U postgres' >/dev/null;then exit 0;fi
     sleep .25
   done
   echo 'database not ready' >&2;exit 1;;
 stop) owner;docker stop -t 10 "$db" >/dev/null;;
 *) echo 'usage: db.sh start|stop' >&2;exit 2;;
esac
