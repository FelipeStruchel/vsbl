#!/usr/bin/env bash
# Starts a private Postgres (port 55433, own data dir, no sudo/docker) and the
# real signaling server (port 18081) for desktop-rs contract tests.
# Usage: tools/signaling-test/start.sh ; then
#   export VSBL_SIGNALING_URL=http://127.0.0.1:18081
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
STATE="${VSBL_TEST_STATE:-/tmp/vsbl-signaling-test}"
PGPORT="${VSBL_TEST_PG_PORT:-55433}"
SIGPORT="${VSBL_TEST_SIGNALING_PORT:-18081}"
PGBIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)"
mkdir -p "$STATE"

if [ ! -d "$STATE/pgdata" ]; then
  echo "$ROOT" >/dev/null
  "$PGBIN/initdb" -D "$STATE/pgdata" -U vsbl --auth=trust >/dev/null
fi
if ! "$PGBIN/pg_isready" -q -h 127.0.0.1 -p "$PGPORT"; then
  "$PGBIN/pg_ctl" -D "$STATE/pgdata" -l "$STATE/pg.log" -w \
    -o "-p $PGPORT -k $STATE -c listen_addresses=127.0.0.1" start >/dev/null
fi
"$PGBIN/psql" -h 127.0.0.1 -p "$PGPORT" -U vsbl -d postgres -tc \
  "SELECT 1 FROM pg_database WHERE datname='vsbl_test'" | grep -q 1 \
  || "$PGBIN/createdb" -h 127.0.0.1 -p "$PGPORT" -U vsbl vsbl_test

if [ -f "$STATE/signaling.pid" ] && kill -0 "$(cat "$STATE/signaling.pid")" 2>/dev/null; then
  echo "signaling already running"
else
  cd "$ROOT/signaling"
  PORT="$SIGPORT" DATABASE_URL="postgresql://vsbl@127.0.0.1:$PGPORT/vsbl_test" \
    TURN_SECRET=test TURN_HOST=localhost \
    nohup node node_modules/tsx/dist/cli.mjs src/server.ts >"$STATE/signaling.log" 2>&1 &
  echo $! >"$STATE/signaling.pid"
fi
for _ in $(seq 1 50); do
  curl -fs "http://127.0.0.1:$SIGPORT/socket.io/?EIO=4&transport=polling" >/dev/null 2>&1 && break
  sleep 0.2
done
echo "ready: export VSBL_SIGNALING_URL=http://127.0.0.1:$SIGPORT"
