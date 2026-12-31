#!/usr/bin/env bash
# Sourced only by local builds and release packaging. No dependency downloads.
prepare_viewer(){
  local target arch compiler entry
  case $(uname -s) in Darwin) target=darwin;;Linux) target=linux;;*) target=unknown;;esac
  case $(uname -m) in arm64|aarch64) arch=arm64;;x86_64|amd64) arch=x64;;*) arch=unknown;;esac
  compiler=${NINOID_ESBUILD:-"$root/../../../node_modules/.pnpm/@esbuild+$target-$arch@0.28.1/node_modules/@esbuild/$target-$arch/bin/esbuild"}
  entry="${NINOID_WEB_LIBS:-$root/../../../packages/sdk/node_modules}/@novnc/novnc/core/rfb.js"
  if [[ -n ${NINOID_DESKTOP_BUNDLE:-} || -f $root/viewer-rfb.mjs ]];then return;fi
  if [[ ${NINOID_VIEWER_MODULES:-0} == 1 || ! -f $entry ]];then return;fi
  if [[ ! -x $compiler && -z ${NINOID_ESBUILD:-} ]]; then
    echo "Optional esbuild 0.28.1 absent. Serving the original desktop modules." >&2
    return
  fi
  [[ $("$compiler" --version) == 0.28.1 ]] || die 'Set NINOID_ESBUILD to esbuild 0.28.1'
  NINOID_DESKTOP_BUNDLE=$(mktemp "${TMPDIR:-/tmp}/ninoid-viewer.XXXXXXXX")
  export NINOID_DESKTOP_BUNDLE
  trap 'rm -f -- "$NINOID_DESKTOP_BUNDLE"' EXIT
  "$compiler" "$entry" --bundle --minify --format=esm --platform=browser --target=es2022 \
    --legal-comments=inline --log-level=error \
    '--banner:js=/*! noVNC 1.7.0 | MPL-2.0 | See ../LICENSE.txt and ../AUTHORS. Sources: ./rfb.js and imports, plus source/viewer-libs in the release. */' \
    >"$NINOID_DESKTOP_BUNDLE"
}
