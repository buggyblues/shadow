#!/usr/bin/env bash
# Remove only a stopped disposable database and its exact labelled volume.
# Images and the directory (which may contain backups) are never deleted.
set -euo pipefail
source "$(dirname "$0")/local-engine.sh"
umask 077
state=${NINOID_CLOUD_HOME:?select a disposable cluster}
die(){ echo "$*" >&2; exit 1; }
[[ $state = /* && $state != / && -d $state && ! -L $state && -O $state && $(stat -c %a "$state") = 700 ]] || die 'Expected an owned private cloud home'
cd "$state"
[[ -f instance && ! -L instance && -O instance ]] || die 'Missing instance'
if [[ -e database.cluster || -L database.cluster || -e database.json || -L database.json ]];then
  echo 'Managed database. Local database lifecycle operations are disabled.' >&2
  exit 1
fi
id=$(cat instance)
[[ $id =~ ^nc-[a-f0-9]{20}$ ]] || die 'Unexpected instance'
marker=test-only
if [[ -f fixture-only ]];then marker=fixture-only;fi
[[ -f $marker && ! -L $marker && -O $marker ]] && cmp -s instance "$marker" || die 'Disposable marker missing or invalid'
if [[ -e disposed ]];then cmp -s instance disposed && echo 'Already disposed';exit;fi
# Hold all locks while both the check and deletion run.
for role in supervisor controller controller-standby scheduler scheduler-standby node migrate; do
  exec {fd}>"$role.lock"
  flock -n "$fd" || die "Stop $role first"
done
db="$id-db"
vol="$id-data"
[[ $(docker inspect --type container -f '{{.Name}} {{.State.Status}} {{index .Config.Labels "ninoid.compute"}}' "$db") = "/$db exited $id" ]] || die 'Expected an owned, stopped database'
[[ $(docker volume inspect -f '{{.Name}} {{index .Labels "ninoid.compute"}}' "$vol") = "$vol $id" ]] || die 'Expected an owned data volume'
[[ $(docker inspect --type container -f '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql"}}{{.Name}}{{end}}{{end}}' "$db") = "$vol" ]] || die 'Unexpected database mount'
[[ $(docker ps -a --filter "label=ninoid.compute=$id" --format '{{.Names}}') = "$db" ]] || die 'Other cluster containers remain'
[[ $(docker ps -a --filter "volume=$vol" --format '{{.Names}}') = "$db" ]] || die 'Volume still shared'
[[ $(docker volume ls --filter "label=ninoid.compute=$id" --format '{{.Name}}') = "$vol" ]] || die 'Other cluster volumes remain'
echo "Disposable database $db and volume $vol"
if [[ $# == 0 ]];then echo "To permanently discard them pass --confirm $id";exit;fi
[[ $# == 2 && $1 = --confirm && $2 = "$id" ]] || die 'Expected the exact instance ID'
docker rm "$db" >/dev/null
docker volume rm "$vol" >/dev/null
cp instance disposed
echo 'Disposed. Protect or remove the private directory separately.'
