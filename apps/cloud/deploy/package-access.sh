#!/bin/sh
# Build a standalone same-host access worker without a server environment or credentials.
set -eu
umask 077
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
mkdir "${1:?Specify a new worker directory}"
out=$(CDPATH='' cd -- "$1" && pwd)
mkdir -p "$out/apps/server/scripts/access" "$out/apps/cloud/images/computer-access"
cp "$here/access-node.mjs" "$out/"
cp "$here/../images/computer-access/chromium-seccomp.json" "$out/apps/cloud/images/computer-access/"
cd "$here/../../server"
pnpm exec esbuild scripts/computer-access.ts --bundle --platform=node --target=node24 --format=esm \
  --banner:js='import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' \
  --outfile="$out/apps/server/scripts/access/worker.mjs"
node --check "$out/apps/server/scripts/access/worker.mjs"
