#!/usr/bin/env bash
# One private state directory per cluster. No docker or git credentials in source.
set -euo pipefail
umask 077
base=${NINOID_CLOUD_HOME:?set NINOID_CLOUD_HOME to an unused private directory}
name=${1:-dev}
port=${2:-0}
[[ $name =~ ^[a-z][a-z0-9-]{0,30}$ && $port =~ ^[0-9]{1,5}$ && $port -lt 65536 ]]
[[ $base = /* && $base != / && ! -e "$base" && ! -L "$base" ]] || { echo 'choose a new absolute cloud home' >&2;exit 1; }
mkdir -p -- "$(dirname "$base")"
mkdir -m 700 -- "$base"
cd "$base"
printf '%s\n' "$name" >cluster
printf '%s\n' "$port" >port
echo "nc-$(openssl rand -hex 10)" >instance
for f in admin.token postgres.password nc_controller.password nc_scheduler.password;do openssl rand -hex 32 >"$f";done
openssl rand 64 >app.key
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=localhost \
  -addext 'subjectAltName=DNS:localhost,IP:127.0.0.1' -addext 'basicConstraints=critical,CA:FALSE' \
  -keyout key.pem -out cert.pem 2>/dev/null
openssl x509 -in cert.pem -outform DER -out cert.der
openssl pkcs8 -topk8 -nocrypt -in key.pem -outform DER -out key.der
rm key.pem
mkdir pg
# Only socket subdirectory is shared. Parent is 0700.
echo '1' >schema
