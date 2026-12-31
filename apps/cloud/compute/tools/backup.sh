#!/usr/bin/env bash
# Operator-only. Never feed an untrusted dump to PostgreSQL.
set -euo pipefail
umask 077
dir=$(cd "$(dirname "$0")" && pwd -P)
cd "${NINOID_CLOUD_HOME:?}"
op=$1
path=$2
bin=$3
[[ "$path" = /* && ! -L "$path" ]]
id=$(cat instance)
[[ $id =~ ^nc-[a-f0-9]{20}$ ]]
bash "$dir/db.sh" start
trap 'bash "$dir/db.sh" stop' EXIT
# Password exists only inside the DB container's private mount.
db(){ docker exec -i "$id-db" sh -ec 'export PGPASSWORD="$(cat /run/pgpass)"; exec "$@"' db "$@"; }
sql(){ db psql --no-psqlrc -qAt -v ON_ERROR_STOP=1 -U postgres postgres "$@"; }
"$bin" service migrate
[[ "$(sql -c "select count(*) from compute.computers where node is not null or desired='running'")" == 0 ]] || { echo 'Sleep all computers first' >&2;exit 1; }
case "$op" in
 backup|backup-set)
   if [[ "$op" == backup-set ]];then
     [[ ! -e "$path" && ! -L "$path" ]] || { echo 'Choose a new backup directory' >&2;exit 1; }
     destination=$path
     stage=$(mktemp -d "$destination.partial.XXXXXXXX")
     path=$stage/compute.dump
   else
   [[ "$(sql -c "select count(*) from compute.computers where disk_key is not null")" == 0 ]] || { echo 'This metadata backup cannot protect local development disks. Use backup-set instead.' >&2;exit 1; }
   fi
   [[ ! -e "$path" ]] || { echo 'Backup destination already exists' >&2;exit 1; }
   scratch=$(mktemp "$path.XXXXXX")
   trap 'rm -f "$scratch"; bash "$dir/db.sh" stop' EXIT
   sql -c "insert into compute.recovery_policy(queue_cap) select queue_cap from compute.cluster on conflict(singleton) do update set queue_cap=excluded.queue_cap"
   db pg_dump --format=custom --data-only --no-acl --no-owner --schema=compute --exclude-table-data=compute.cluster --exclude-table-data=compute.service_terms --exclude-table-data=compute.samples --exclude-table-data=compute.proposals -U postgres postgres >"$scratch"
   db pg_restore --list <"$scratch" >/dev/null
   ln "$scratch" "$path"
   if [[ $op == backup-set ]];then
     unlink "$scratch"
     trap 'bash "$dir/db.sh" stop' EXIT
     "$bin" service homes "$stage"
     mv -nT "$stage" "$destination"
     [[ ! -e "$stage" ]] || { echo 'Destination changed. Backup kept in the private staging directory.' >&2;exit 1; }
   fi
   echo "Private backup verified. Store it encrypted. Credentials are not portable.";;
 restore|restore-set)
   if [[ "$op" == restore-set ]];then stage=$path; path=$stage/compute.dump;fi
   [[ -f "$path" && -O "$path" && "$(stat -c %a "$path")" = 600 ]] || { echo 'Expected an owned, private backup (0600)' >&2; exit 1; }
   [[ "$(sql -c 'select (select count(*) from compute.tenants)+(select count(*) from compute.nodes)')" == 0 ]] || { echo 'Restore requires an empty cluster' >&2;exit 1; }
   # Service leases belong to one live writer. New dumps exclude them.
   # Filter the TOC as well so existing backups cannot replay a PID or term
   # over the two unowned rows initialized by the target schema.
   toc=$(db pg_restore --list <"$path" | awk '!($4=="TABLE" && $5=="DATA" && $6=="compute" && $7=="service_terms")')
   [[ -n $toc && $toc == *" TABLE DATA compute "* ]] || { echo 'Missing compute inventory' >&2;exit 1; }
   db bash -ec 'pg_restore --use-list=<(printf "%s\n" "$1") --data-only --single-transaction \
     --no-owner --no-acl --exit-on-error -U postgres -d postgres' restore "$toc" <"$path"
   [[ "$(sql -c 'select count(*) from compute.service_terms where term=0 and owner_pid is null and owner_start is null')" == 2 ]] || { echo 'Unexpected restored leadership' >&2;exit 1; }
   sql <<'SQL'
BEGIN;
DO $$ BEGIN
 IF EXISTS(select from compute.computers where desired='running' or node is not null)
    OR EXISTS(select from compute.jobs where state in ('running','queued'))
 THEN RAISE EXCEPTION 'backup was not offline'; END IF;
END $$;
UPDATE compute.nodes SET enabled=false,draining=true,beat=null,offered='{}',epoch=epoch+1,
 digest=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex');
UPDATE compute.endpoints SET enabled=false,digest=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex');
UPDATE compute.delegations SET enabled=false,digest=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex');
UPDATE compute.projects SET enabled=false,revision=revision+1,
 digest=encode(sha256(convert_to(gen_random_uuid()::text,'UTF8')),'hex');
UPDATE compute.cluster SET paused=true,queue_cap=coalesce((select queue_cap from compute.recovery_policy),queue_cap);
DO $$ BEGIN
 IF (select sum(reserved_pending) from compute.tenants)>(select queue_cap from compute.cluster)
 THEN RAISE EXCEPTION 'invalid queue reservation policy'; END IF;
END $$;
INSERT INTO compute.events(kind,subject) VALUES('cluster.restore','cluster');
COMMIT;
SQL
   if [[ $op == restore-set ]];then
     "$bin" service homes "$stage" --restore-image "$4"
   else
     [[ "$(sql -c "select count(*) from compute.computers where disk_key is not null")" == 0 ]] || { echo 'Use restore-set with the complete backup' >&2;exit 1; }
   fi
   echo 'Restored paused. Re-enrol nodes, reissue project credentials, check policies and resume.';;
 *) exit 2;;
esac
