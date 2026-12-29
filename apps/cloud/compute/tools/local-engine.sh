#!/usr/bin/env bash
# Node Manager and the Docker CLI must talk to the same local daemon. Never
# inherit a remote CLI context for bootstrap, maintenance or disposable tests.
export NINOID_DOCKER_SOCKET=${NINOID_DOCKER_SOCKET:-/var/run/docker.sock}
[[ "$NINOID_DOCKER_SOCKET" = /* && -S "$NINOID_DOCKER_SOCKET" ]] || { echo 'Expected a local Docker Unix socket' >&2;exit 1; }
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH
export DOCKER_HOST="unix://$NINOID_DOCKER_SOCKET"
