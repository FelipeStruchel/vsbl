#!/usr/bin/env bash
# Gate A measurement (Task 15 step 3): vsbl-headless.exe driven by viewer-e2e.mjs --spike-exe (same method as 9c),
# plus resources.ps1 (process-sum CPU/working set) sampled during the measurement window. NO impairment (the loss rounds
# need Clumsy as Administrator, see tools/baseline/impair.ps1).
# Usage: tools/baseline/gate-a.sh [rounds=3] [seconds=45]   (results in /mnt/c/Users/<u>/vsbl-build/baseline/gatea-*.json|.res.json)
set -uo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
rounds="${1:-3}"; secs="${2:-45}"
winuser="$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')"
D="/mnt/c/Users/$winuser/vsbl-build/baseline"
exe='C:\t\lw\release\vsbl-headless.exe'
VSBL_TEST_SIGNALING_PORT=8080 "$root/tools/signaling-test/start.sh" || exit 1
cd "$root/web" && { node node_modules/vite/bin/vite.js --host 127.0.0.1 --strictPort >/tmp/vsbl-vite-e2e.log 2>&1 & vite_pid=$!; }
cd "$root"
for _ in $(seq 1 50); do curl -fs http://127.0.0.1:5173/ >/dev/null 2>&1 && break; sleep 0.2; done
for fps in 30 60; do
  for r in $(seq 1 "$rounds"); do
    tag="gatea-$fps-r$r"
    echo "== $tag"
    (
      for _ in $(seq 1 120); do [[ "$(tasklist.exe 2>/dev/null)" == *vsbl-headless* ]] && break; sleep 0.5; done
      sleep 10
      cd /mnt/c && powershell.exe -NoProfile -File "C:\\Users\\$winuser\\vsbl-build\\baseline\\resources.ps1" -ProcessName vsbl-headless -Seconds $((secs-12)) </dev/null > "$D/$tag.res.json" 2>&1
    ) &
    sampler=$!
    "$root/tools/baseline/run-win.sh" --spike-exe "$exe" --fps "$fps" --seconds "$secs" --out "$tag.json" --spike-log "$tag.host.log" >/dev/null 2>"$D/$tag.err" || echo "run failed: $tag"
    wait $sampler
    python3 - "$D/$tag.json" "$D/$tag.res.json" <<'PY'
import json,sys
try:
    r=json.load(open(sys.argv[1])); s=json.load(open(sys.argv[2]))
    print(r['latencyMs'], 'fps', r['viewer']['presentedFps'], 'ttff', r['timeToFirstFrameMs'], 'cpu%machine', s['cpuPct'], 'ws', s['workingSetMb'])
except Exception as e: print('parse failed', e)
PY
  done
done
kill "$vite_pid" 2>/dev/null
"$root/tools/signaling-test/stop.sh"
