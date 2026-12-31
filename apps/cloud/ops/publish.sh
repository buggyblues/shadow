#!/bin/sh
# Deploy application-independent operator code. Does not start, stop or recreate services.
set -eu
umask 077
host=${1:?Supply SSH destination}
pub=${2:?Supply only recipient.asc}
case "$host" in -*|*[!a-zA-Z0-9_.@-]*|'') exit 2 ;; esac
test "$(basename "$pub")" = recipient.asc
grep -q '^-----BEGIN PGP PUBLIC KEY BLOCK-----' "$pub"
if grep -q 'PRIVATE KEY' "$pub"; then exit 2; fi
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -f "$tmp/ops.tgz" "$tmp/recipient.asc"; rmdir "$tmp"' EXIT
install -m 600 "$pub" "$tmp/recipient.asc"
COPYFILE_DISABLE=1 tar -czf "$tmp/ops.tgz" -C "$here" \
  common.py backup.py drill.py monitor.py probes.py schedule.py ninoid.py test_ops.py store.cjs \
  -C "$tmp" recipient.asc
hash=$(shasum -a 256 "$tmp/ops.tgz" | cut -d' ' -f1)
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no "$host" "
set -eu
umask 077
cd ninoid-cloud
test -f compose.yaml && test -f .env || exit 2
mkdir -p -m 700 ops ops-data
exec 9>ops/install.lock
flock -n 9
sha=$hash
pkg=ops/\$sha.tgz
cat > \"\$pkg.part\"
echo \"\$sha  \$pkg.part\" | sha256sum -c -
mv \"\$pkg.part\" \"\$pkg\"
version=ops/\$sha
if [ ! -d \"\$version\" ]; then
  stage=\$(mktemp -d ops/.new-XXXXXX)
  tar -xzf \"\$pkg\" -C \"\$stage\"
  (cd \"\$stage\" && /usr/bin/python3 -B -m unittest -q test_ops)
  mv \"\$stage\" \"\$version\"
fi
if [ -e ops-data/recipient.asc ]; then
  cmp \"\$version/recipient.asc\" ops-data/recipient.asc
else
  install -m 600 \"\$version/recipient.asc\" ops-data/recipient.asc
fi
ln -s \"\$sha\" ops/.activate-\$\$
mv -Tf ops/.activate-\$\$ ops/current
echo \"Installed \$sha\"
" < "$tmp/ops.tgz"
