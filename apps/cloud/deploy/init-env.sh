#!/bin/sh
set -eu
umask 077
case "${1:-}" in
  local)
    hosts='API_HOST=api.ninoid.test:18443
HUB_HOST=hub.ninoid.test:18443
COMMUNITY_HOST=community.ninoid.test:18443
STUDIO_HOST=studio.ninoid.test:18443
HTTP_BIND=127.0.0.1:18080
HTTPS_BIND=127.0.0.1:18443
HTTPS_PORT=18443
TLS_OPTION=local_certs
TAG=local'
    ;;
  production)
    hosts='API_HOST=api.ninoid.com
HUB_HOST=hub.ninoid.com
COMMUNITY_HOST=community.ninoid.com
STUDIO_HOST=studio.ninoid.com
POSTGRES_IMAGE=postgres@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5
RUSTFS_IMAGE=rustfs/rustfs@sha256:ed9210d6411d77ffceb70d94b964a3cb7d225983368bc25bebe01e995293dcc2
TAG=production'
    ;;
  *) echo 'Expected local or production' >&2; exit 1;;
esac
# Never rotate service credentials as part of an image rollout.
set -C
test ! -e .env
test -e oauth.env || : > oauth.env
cat > .env <<EOF
$hosts
DB_PASSWORD=$(openssl rand -hex 32)
OBJECT_KEY=$(openssl rand -hex 10)
OBJECT_SECRET=$(openssl rand -hex 20)
ACCOUNT_SECRET=$(openssl rand -hex 48)
CREATIVE_SECRET=$(openssl rand -hex 48)
EOF
