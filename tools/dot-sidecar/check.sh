#!/bin/sh
set -eu
docker build -t dot-sidecar:check .
id=$(docker run -d --rm --security-opt "seccomp=$PWD/seccomp.json" --shm-size=512m \
  -e DOT_ADMIN_KEY="$(openssl rand -hex 32)" -e DOT_API_KEY="$(openssl rand -hex 32)" \
  --entrypoint dbus-run-session dot-sidecar:check sh fixture.sh)
trap 'docker stop -t 3 "$id" >/dev/null || true' EXIT
sleep 5
docker exec "$id" python3 /opt/dot/smoke.py
