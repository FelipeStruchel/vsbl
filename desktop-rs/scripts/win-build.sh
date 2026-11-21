#!/usr/bin/env bash
# Usage: scripts/win-build.sh <cargo args...>
# Copies desktop-rs/ (minus every target/ dir) to the Windows side via /mnt/c and runs cargo there.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
winuser="${WIN_USER:-$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')}"
dest="/mnt/c/Users/$winuser/vsbl-build/desktop-rs"
mkdir -p "$dest"
tar -C "$here" --exclude=./target --exclude=target -cf - . | tar -C "$dest" -xf -
args="$*"
# VS2019 Build Tools ships cmake but does not put it on PATH; libopus (opusic-sys) needs it.
vscmake='C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin'
cd /mnt/c
cmd.exe /c "set PATH=%USERPROFILE%\\.cargo\\bin;$vscmake;%PATH% && cd /d C:\\Users\\$winuser\\vsbl-build\\desktop-rs && cargo $args"
