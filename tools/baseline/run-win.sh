#!/usr/bin/env bash
# Runs viewer-e2e.mjs with WINDOWS node (host page, spike and viewer must share the Windows
# display and clock). Never via UNC: tools/baseline is copied to /mnt/c/... (drvfs passthrough).
# VSBL_NODE_SCRIPT=e2e-headless.mjs runs another script of this folder (default viewer-e2e.mjs).
# Usage: tools/baseline/run-win.sh --engine webrtcrs --fps 30 --seconds 60 --out run.json
# Out/log paths are relative to the Windows copy (read them back from /mnt/c/Users/<u>/vsbl-build/baseline/).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
winuser="${WIN_USER:-$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')}"
dest="/mnt/c/Users/$winuser/vsbl-build/baseline"
mkdir -p "$dest"
tar -C "$here" --exclude=node_modules --exclude='*.json.out' -cf - . | tar -C "$dest" -xf -
spike_root="C:\\Users\\$winuser\\vsbl-build\\desktop-rs\\spikes"
cd /mnt/c
cmd.exe /c "cd /d C:\\Users\\$winuser\\vsbl-build\\baseline && (if not exist node_modules npm ci) && set VSBL_SPIKES=$spike_root&& node ${VSBL_NODE_SCRIPT:-viewer-e2e.mjs} $*" </dev/null
