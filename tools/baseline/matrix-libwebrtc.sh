#!/usr/bin/env bash
# usage: matrix-lw.sh <label> <reps> "<fps list>" -- extra harness args
label=$1; reps=$2; fpss=$3; shift 4
D=${BASELINE_DIR:?set BASELINE_DIR, e.g. /mnt/c/Users/<you>/vsbl-build/baseline}
mkdir -p $D/9b
for fps in $fpss; do for r in $(seq 1 $reps); do
  f=9b/$label-$fps-r$r
  ( sleep 25; for i in 1 2 3; do cd /mnt/c; tasklist.exe /FI "IMAGENAME eq rtc-libwebrtc-spike.exe" /FO CSV /NH 2>/dev/null </dev/null | tr -d '\r' >> $D/$f.mem; sleep 6; done ) &
  "$(dirname "$(readlink -f "$0")")/run-win.sh" --engine libwebrtc --spike-exe 'C:\t\lw\release\rtc-libwebrtc-spike.exe' --fps $fps --seconds 45 --trace --out $f.json --trace-out $f.trace.json --spike-log $f.spike.log "$@" >$D/$f.out 2>&1
  wait
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(process.argv[2],r.latencyMs.p50,r.latencyMs.p95,r.latencyMs.p99,"jb",Math.round(r.statsDelta.jitterBufferDelayMs),"fps",r.viewer.presentedFps,"cpu",r.spike.avgCpuPctOfOneCore.toFixed(1),"kbps",Math.round(r.spike.avgKbpsOut),"pli",r.spike.pliTotal,"idr",r.statsDelta.keyFramesDecoded)' $D/$f.json $label-$fps-r$r || echo "$label-$fps-r$r FAILED: $(tail -3 $D/$f.out)"
done; done
