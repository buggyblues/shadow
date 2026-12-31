#!/usr/bin/env bash

set -euo pipefail
export LC_ALL=C
export LANG=C

usage() {
  cat <<'USAGE'
Usage:
  scripts/ops/hotfix-prod.sh [--target all|server|web] [--skip-build] [--dry-run]

Environment:
  PROD_SSH_HOST             Required unless set in the env file. Never logged.
  PROD_SSH_USER             Default: root
  PROD_SSH_PORT             Default: 22
  PROD_SSH_KEY_PATH         Optional SSH private key path
  PROD_REMOTE_PATH          Default: /workspace/shadow
  SHADOW_HOTFIX_ENV_FILE    Default: .tmp/prod-hotfix.env

Recommended local env file, ignored by git:
  .tmp/prod-hotfix.env

The script hot-patches production containers by copying built artifacts and
source files into staged paths inside the containers, then swapping them in and
restarting the containers. It does not build or pull Docker images.
USAGE
}

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -- "$SCRIPT_DIR/../.." && pwd)"

ENV_FILE="${SHADOW_HOTFIX_ENV_FILE:-$REPO_ROOT/.tmp/prod-hotfix.env}"
if [ -f "$ENV_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  set +a
fi

TARGET="${SHADOW_HOTFIX_TARGET:-all}"
HOST="${PROD_SSH_HOST:-}"
USER="${PROD_SSH_USER:-root}"
PORT="${PROD_SSH_PORT:-22}"
REMOTE_PATH="${PROD_REMOTE_PATH:-/workspace/shadow}"
SKIP_BUILD=0
DRY_RUN=0
KEEP_ARCHIVE=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --target)
      TARGET="$2"
      shift 2
      ;;
    --host)
      HOST="$2"
      shift 2
      ;;
    --user)
      USER="$2"
      shift 2
      ;;
    --port)
      PORT="$2"
      shift 2
      ;;
    --remote-path)
      REMOTE_PATH="$2"
      shift 2
      ;;
    --env-file)
      ENV_FILE="$2"
      if [ -f "$ENV_FILE" ]; then
        set -a
        # shellcheck disable=SC1090
        . "$ENV_FILE"
        set +a
        HOST="${PROD_SSH_HOST:-$HOST}"
        USER="${PROD_SSH_USER:-$USER}"
        PORT="${PROD_SSH_PORT:-$PORT}"
        REMOTE_PATH="${PROD_REMOTE_PATH:-$REMOTE_PATH}"
      fi
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --keep-archive)
      KEEP_ARCHIVE=1
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

case "$TARGET" in
  all | server | web) ;;
  *)
    printf 'Invalid --target value: %s\n' "$TARGET" >&2
    usage >&2
    exit 2
    ;;
esac

if [ -z "$HOST" ]; then
  printf 'Missing production SSH host. Set PROD_SSH_HOST in %s or pass --host.\n' "$ENV_FILE" >&2
  exit 2
fi

if [[ "$HOST" == *@* ]]; then
  USER="${HOST%@*}"
  HOST="${HOST##*@}"
fi

if [ -z "$HOST" ] || [ -z "$USER" ]; then
  printf 'Invalid SSH target. Use --host <host> or --host <user@host>; host is never logged.\n' >&2
  exit 2
fi

if ! command -v rsync >/dev/null 2>&1; then
  printf 'rsync is required for staging hotfix artifacts.\n' >&2
  exit 127
fi

quote() {
  printf '%q' "$1"
}

log_step() {
  printf '\n==> %s\n' "$1"
}

run_local() {
  printf '+ %s\n' "$*"
  "$@"
}

copy_dir() {
  local src="$1"
  local dest="$2"
  if [ ! -d "$src" ]; then
    return 0
  fi
  mkdir -p "$dest"
  rsync -a --delete \
    --exclude node_modules \
    --exclude .turbo \
    --exclude .vite \
    --exclude .tmp \
    --exclude coverage \
    --exclude data \
    --exclude '*.tsbuildinfo' \
    "$src/" "$dest/"
}

copy_file() {
  local src="$1"
  local dest="$2"
  if [ ! -f "$src" ]; then
    return 0
  fi
  mkdir -p "$(dirname -- "$dest")"
  cp "$src" "$dest"
}

build_server() {
  log_step 'Building server artifacts locally'
  run_local pnpm --filter @shadowob/shared build
  run_local pnpm --filter @shadowob/sdk build
  run_local pnpm --filter @shadowob/server build
}

build_web() {
  log_step 'Building web artifacts locally'
  run_local pnpm --filter @shadowob/website build
  run_local pnpm --filter @shadowob/web build
}

stage_server() {
  local dest="$1/server/app"
  copy_dir "$REPO_ROOT/packages/shared/dist" "$dest/packages/shared/dist"
  copy_dir "$REPO_ROOT/packages/sdk/dist" "$dest/packages/sdk/dist"
  copy_dir "$REPO_ROOT/apps/server/dist" "$dest/apps/server/dist"
  copy_dir "$REPO_ROOT/apps/server/src/db/migrations" "$dest/apps/server/migrations"
  copy_file "$REPO_ROOT/packages/shared/package.json" "$dest/packages/shared/package.json"
  copy_file "$REPO_ROOT/packages/sdk/package.json" "$dest/packages/sdk/package.json"
  copy_file "$REPO_ROOT/apps/server/package.json" "$dest/apps/server/package.json"
}

stage_web() {
  local dest="$1/web"
  copy_dir "$REPO_ROOT/website/doc_build" "$dest/site"
  copy_dir "$REPO_ROOT/apps/web/dist" "$dest/app"
  copy_file "$REPO_ROOT/apps/web/dist/logo.png" "$dest/site/logo.png"
  copy_file "$REPO_ROOT/apps/web/nginx.conf" "$1/web/nginx/default.conf"
}

if [ "$SKIP_BUILD" -eq 0 ]; then
  case "$TARGET" in
    all)
      build_server
      build_web
      ;;
    server)
      build_server
      ;;
    web)
      build_web
      ;;
  esac
else
  log_step 'Skipping local build; using existing artifacts'
fi

STAMP="$(date +%Y%m%d%H%M%S)"
WORK_DIR="$REPO_ROOT/.tmp/hotfix/$STAMP"
STAGE_DIR="$WORK_DIR/stage"
ARCHIVE="$WORK_DIR/shadow-hotfix-$TARGET.tar.gz"
REMOTE_ARCHIVE="/tmp/shadow-hotfix-$TARGET-$STAMP.tar.gz"

rm -rf "$WORK_DIR"
mkdir -p "$STAGE_DIR"

log_step 'Staging hotfix payload'
case "$TARGET" in
  all)
    stage_server "$STAGE_DIR"
    stage_web "$STAGE_DIR"
    ;;
  server)
    stage_server "$STAGE_DIR"
    ;;
  web)
    stage_web "$STAGE_DIR"
    ;;
esac

tar -C "$STAGE_DIR" -czf "$ARCHIVE" .

SSH_COMMON=(
  -o ConnectTimeout="${PROD_SSH_CONNECT_TIMEOUT:-20}"
  -o ConnectionAttempts="${PROD_SSH_CONNECTION_ATTEMPTS:-3}"
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=4
  -o StrictHostKeyChecking=accept-new
)
SSH_CMD=(ssh "${SSH_COMMON[@]}")
SCP_CMD=(scp "${SSH_COMMON[@]}")

if [ "$PORT" != "22" ]; then
  SSH_CMD+=(-p "$PORT")
  SCP_CMD+=(-P "$PORT")
fi

KEY_PATH="${PROD_SSH_KEY_PATH:-${SSH_KEY_PATH:-}}"
if [ -n "$KEY_PATH" ]; then
  SSH_CMD+=(-i "$KEY_PATH")
  SCP_CMD+=(-i "$KEY_PATH")
fi

if [ -n "${SSHPASS:-}" ] && [ -z "$KEY_PATH" ]; then
  if ! command -v sshpass >/dev/null 2>&1; then
    printf 'SSHPASS is set, but sshpass is not installed.\n' >&2
    exit 127
  fi
  SSH_CMD=(sshpass -e "${SSH_CMD[@]}")
  SCP_CMD=(sshpass -e "${SCP_CMD[@]}")
fi

REMOTE="${USER}@${HOST}"

printf '\nHotfix target: %s@<redacted>:%s\n' "$USER" "$REMOTE_PATH"
printf 'Hotfix scope: %s\n' "$TARGET"
printf 'Payload: %s\n' "${ARCHIVE#$REPO_ROOT/}"

if [ "$DRY_RUN" -eq 1 ]; then
  printf '[dry-run] would upload payload and patch containers; SSH host is redacted.\n'
  exit 0
fi

log_step 'Uploading hotfix payload'
"${SCP_CMD[@]}" "$ARCHIVE" "$REMOTE:$REMOTE_ARCHIVE" >/dev/null

log_step 'Patching remote containers'
"${SSH_CMD[@]}" "$REMOTE" \
  "TARGET=$(quote "$TARGET") REMOTE_ARCHIVE=$(quote "$REMOTE_ARCHIVE") REMOTE_PATH=$(quote "$REMOTE_PATH") bash -s" <<'REMOTE'
set -euo pipefail

tmp_dir="$(mktemp -d /tmp/shadow-hotfix.XXXXXX)"

cleanup() {
  rm -rf "$tmp_dir"
  rm -f "$REMOTE_ARCHIVE"
}
trap 'status=$?; cleanup "$status"; exit "$status"' EXIT

tar -xzf "$REMOTE_ARCHIVE" -C "$tmp_dir"

container_for() {
  service="$1"
  project="${2:-}"
  explicit_var="HOTFIX_$(printf '%s' "$service" | tr '[:lower:]-' '[:upper:]_')_CONTAINER"
  explicit="${!explicit_var:-}"
  if [ -n "$explicit" ]; then
    printf '%s\n' "$explicit"
    return 0
  fi

  if [ -n "$project" ]; then
    found="$(docker ps -aq \
      --filter "label=com.docker.compose.project=$project" \
      --filter "label=com.docker.compose.service=$service" \
      | head -n 1)"
  else
    found="$(docker ps -aq --filter "label=com.docker.compose.service=$service" | head -n 1)"
  fi

  if [ -z "$found" ]; then
    found="$(docker ps -aq --filter "name=$service" | head -n 1)"
  fi

  if [ -z "$found" ]; then
    printf 'Unable to find running container for service %s.\n' "$service" >&2
    return 1
  fi

  printf '%s\n' "$found"
}

copy_tree() {
  container="$1"
  src="$2"
  dest="$3"
  parent="$(dirname "$dest")"
  base="$(basename "$dest")"
  stage="/tmp/shadow-hotfix-copy.$base.$$"
  backup="/tmp/shadow-hotfix-backup.$base.$$"

  if [ ! -d "$src" ]; then
    return 0
  fi

  docker exec -u 0 "$container" sh -lc "rm -rf $(printf '%q' "$stage") && mkdir -p $(printf '%q' "$stage")"
  tar -C "$src" -cf - . | docker exec -i -u 0 "$container" sh -lc "tar -C $(printf '%q' "$stage") -xf -"
  docker exec -u 0 "$container" sh -lc "set -e; rm -rf $(printf '%q' "$backup"); mkdir -p $(printf '%q' "$parent"); if [ -e $(printf '%q' "$dest") ]; then mv $(printf '%q' "$dest") $(printf '%q' "$backup"); fi; if mv $(printf '%q' "$stage") $(printf '%q' "$dest"); then rm -rf $(printf '%q' "$backup"); else status=\$?; if [ -e $(printf '%q' "$backup") ]; then mv $(printf '%q' "$backup") $(printf '%q' "$dest"); fi; exit \$status; fi"
  docker exec -u 0 "$container" sh -lc "test -d $(printf '%q' "$dest")"
}

copy_file() {
  container="$1"
  src="$2"
  dest="$3"
  parent="$(dirname "$dest")"
  base="$(basename "$dest")"
  stage="/tmp/shadow-hotfix-file.$base.$$"
  backup="/tmp/shadow-hotfix-file-backup.$base.$$"

  if [ ! -f "$src" ]; then
    return 0
  fi

  docker exec -u 0 "$container" sh -lc "mkdir -p $(printf '%q' "$parent")"
  docker cp "$src" "$container:$stage"
  docker exec -u 0 "$container" sh -lc "set -e; test -f $(printf '%q' "$stage"); rm -f $(printf '%q' "$backup"); if [ -e $(printf '%q' "$dest") ]; then mv $(printf '%q' "$dest") $(printf '%q' "$backup"); fi; if mv $(printf '%q' "$stage") $(printf '%q' "$dest"); then rm -f $(printf '%q' "$backup"); else status=\$?; if [ -e $(printf '%q' "$backup") ]; then mv $(printf '%q' "$backup") $(printf '%q' "$dest"); fi; exit \$status; fi"
}

copy_site_tree_preserve_app() {
  container="$1"
  src="$2"
  dest="$3"
  stage="/tmp/shadow-hotfix-site.$$"
  backup="/tmp/shadow-hotfix-site-backup.$$"

  if [ ! -d "$src" ]; then
    return 0
  fi

  docker exec -u 0 "$container" sh -lc "rm -rf $(printf '%q' "$stage") $(printf '%q' "$backup") && mkdir -p $(printf '%q' "$stage")"
  tar -C "$src" -cf - . | docker exec -i -u 0 "$container" sh -lc "tar -C $(printf '%q' "$stage") -xf -"
  docker exec -u 0 "$container" sh -lc "set -e; mkdir -p $(printf '%q' "$dest") $(printf '%q' "$backup"); find $(printf '%q' "$dest") -mindepth 1 -maxdepth 1 ! -name app -exec sh -c 'backup=\"\$1\"; shift; for path do mv \"\$path\" \"\$backup\"/; done' sh $(printf '%q' "$backup") {} +; if cp -a $(printf '%q' "$stage")/. $(printf '%q' "$dest")/; then rm -rf $(printf '%q' "$stage") $(printf '%q' "$backup"); else status=\$?; find $(printf '%q' "$dest") -mindepth 1 -maxdepth 1 ! -name app -exec rm -rf {} +; cp -a $(printf '%q' "$backup")/. $(printf '%q' "$dest")/ || true; exit \$status; fi"
}

wait_container_ready() {
  container="$1"
  label="$2"
  for _ in $(seq 1 30); do
    state="$(docker inspect -f '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || true)"
    case "$state" in
      "true none" | "true healthy")
        return 0
        ;;
      "true starting")
        sleep 1
        ;;
      *)
        sleep 1
        ;;
    esac
  done
  printf '%s container did not become ready after restart.\n' "$label" >&2
  docker logs "$container" --tail=80 >&2 || true
  return 1
}

patch_server() {
  container="$(container_for server)"
  printf 'Patching server container %s\n' "${container:0:12}"
  copy_tree "$container" "$tmp_dir/server/app/packages/shared/dist" "/app/packages/shared/dist"
  copy_tree "$container" "$tmp_dir/server/app/packages/sdk/dist" "/app/packages/sdk/dist"
  copy_tree "$container" "$tmp_dir/server/app/apps/server/dist" "/app/apps/server/dist"
  copy_tree "$container" "$tmp_dir/server/app/apps/server/migrations" "/app/apps/server/migrations"
  copy_file "$container" "$tmp_dir/server/app/packages/shared/package.json" "/app/packages/shared/package.json"
  copy_file "$container" "$tmp_dir/server/app/packages/sdk/package.json" "/app/packages/sdk/package.json"
  copy_file "$container" "$tmp_dir/server/app/apps/server/package.json" "/app/apps/server/package.json"
  docker restart "$container" >/dev/null
  wait_container_ready "$container" server
  printf 'Restarted server container %s\n' "${container:0:12}"
}

patch_web() {
  container="$(container_for web)"
  printf 'Patching web container %s\n' "${container:0:12}"
  copy_site_tree_preserve_app "$container" "$tmp_dir/web/site" "/usr/share/nginx/html"
  copy_tree "$container" "$tmp_dir/web/app" "/usr/share/nginx/html/app"
  copy_file "$container" "$tmp_dir/web/nginx/default.conf" "/etc/nginx/conf.d/default.conf"
  docker exec -u 0 "$container" nginx -t >/dev/null
  docker restart "$container" >/dev/null
  wait_container_ready "$container" web
  printf 'Restarted web container %s\n' "${container:0:12}"
}

case "$TARGET" in
  all)
    patch_server
    patch_web
    ;;
  server)
    patch_server
    ;;
  web)
    patch_web
    ;;
esac

printf '\nContainer status after hotfix:\n'
docker ps --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' \
  | awk 'NR == 1 || /shadow|server/'
REMOTE

if [ "$KEEP_ARCHIVE" -eq 0 ]; then
  rm -rf "$WORK_DIR"
fi

printf '\nHotfix complete. SSH host was not logged.\n'
