#!/usr/bin/env bash
# Task 13 e2e (needs a Windows desktop session): real web viewer <- PeerHub/LibwebrtcEngine host.
# Prereq: scripts/win-build-lw.sh build --release -p vsbl-rtc --features libwebrtc --bins
#   VSBL_TEST_SIGNALING_PORT=8080 tools/signaling-test/start.sh ; (cd web && npx vite --host 127.0.0.1 &)
# Usage: desktop-rs/scripts/e2e-rtc.sh [extra viewer-e2e args]; success = the JSON has latency samples and the
# host log has `METRICS_OK` (rtt_ms + fps from PeerHub::metrics_all within 3 s of the first peer connecting).
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
D=/mnt/c/Users/$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')/vsbl-build/baseline
mkdir -p "$D/t13"
"$root/tools/baseline/run-win.sh" --engine libwebrtc --spike-exe 'C:\t\lw\release\vsbl-rtc-e2e.exe' --fps 30 --seconds 15 --out t13/run.json --spike-log t13/run.spike.log "$@"
grep -E "METRICS_(OK|FAIL)" "$D/t13/run.spike.log"
