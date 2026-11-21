#!/usr/bin/env bash
# Usage: scripts/win-build.sh <cargo args...>
# Copies desktop-rs/ (minus target/) to the Windows side via /mnt/c and runs cargo there.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
winuser="${WIN_USER:-$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')}"
dest="/mnt/c/Users/$winuser/vsbl-build/desktop-rs"
mkdir -p "$dest"
tar -C "$here" --exclude=./target -cf - . | tar -C "$dest" -xf -
args="$*"
cd /mnt/c
cmd.exe /c "set PATH=%USERPROFILE%\\.cargo\\bin;%PATH% && cd /d C:\\Users\\$winuser\\vsbl-build\\desktop-rs && cargo $args"
