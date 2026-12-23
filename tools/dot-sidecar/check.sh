#!/bin/sh
set -eu
docker build -t dot-sidecar:check .
key=$(openssl rand -hex 32)
id=$(docker run -p 127.0.0.1::8787 -d --rm --security-opt "seccomp=$PWD/seccomp.json" --shm-size=512m \
  -e DOT_ADMIN_KEY="$(openssl rand -hex 32)" -e DOT_API_KEY="$key" \
  --entrypoint dbus-run-session dot-sidecar:check sh fixture.sh)
trap 'docker stop -t 3 "$id" >/dev/null || true' EXIT
docker exec "$id" cat /opt/dot/seccomp.json | cmp - seccomp.json
sleep 5
docker exec "$id" python3 /opt/dot/smoke.py
DOT_FIXTURE_PORT=$(docker port "$id" 8787/tcp | cut -d: -f2) DOT_FIXTURE_KEY="$key" node --test discord.test.cjs
