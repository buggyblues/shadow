#!/usr/bin/env bash
set -euo pipefail
[[ ${NINOID_TEST_DISPOSABLE:-} = 1 ]]
testdir=$(cd "$(dirname "$0")" && pwd -P)
repo=$(cd "$testdir/../../../.." && pwd -P)
export NODE_EXTRA_CA_CERTS="${NINOID_CLOUD_HOME:?}/cert.pem"
export NINOID_SDK_CASE=$(openssl rand -hex 6)
export PYTHONPATH="$repo/packages/sdk-python"
export PYTHONDONTWRITEBYTECODE=1
tsx="$repo/packages/sdk/node_modules/.bin/tsx"
"$tsx" "$testdir/cross-sdk.ts" create
python3 "$testdir/cross-sdk.py"
"$tsx" "$testdir/cross-sdk.ts" verify
