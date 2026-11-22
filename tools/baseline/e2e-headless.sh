#!/usr/bin/env bash
# Starts signaling+PG (port 8080) and the web dev server in WSL, runs tools/baseline/e2e-headless.mjs with Windows node,
# then stops everything it started. Prereq: desktop-rs/scripts/win-build-lw.sh build --release -p vsbl-core --features libwebrtc --bins
# Usage: tools/baseline/e2e-headless.sh [e2e-headless.mjs args]   (results: /mnt/c/Users/<u>/vsbl-build/baseline/<--out>)
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
VSBL_TEST_SIGNALING_PORT=8080 "$root/tools/signaling-test/start.sh" || exit 1
cd "$root/web" && { node node_modules/vite/bin/vite.js --host 127.0.0.1 --strictPort >/tmp/vsbl-vite-e2e.log 2>&1 & vite_pid=$!; }
cd "$root"
for _ in $(seq 1 50); do curl -fs http://127.0.0.1:5173/ >/dev/null 2>&1 && break; sleep 0.2; done
VSBL_NODE_SCRIPT=e2e-headless.mjs "$root/tools/baseline/run-win.sh" "$@"
rc=$?
kill "$vite_pid" 2>/dev/null
"$root/tools/signaling-test/stop.sh"
exit $rc
