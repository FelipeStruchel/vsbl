#!/usr/bin/env bash
# Stops what start.sh started (signaling server, then the private Postgres).
set -uo pipefail
STATE="${VSBL_TEST_STATE:-/tmp/vsbl-signaling-test}"
PGBIN="$(ls -d /usr/lib/postgresql/*/bin | sort -V | tail -1)"
if [ -f "$STATE/signaling.pid" ]; then
  kill "$(cat "$STATE/signaling.pid")" 2>/dev/null || true
  rm -f "$STATE/signaling.pid"
fi
[ -d "$STATE/pgdata" ] && "$PGBIN/pg_ctl" -D "$STATE/pgdata" -m fast stop >/dev/null 2>&1 || true
echo stopped
