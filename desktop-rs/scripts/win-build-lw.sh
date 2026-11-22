#!/usr/bin/env bash
# Like win-build.sh but for spikes/rtc-libwebrtc: short paths (webrtc headers blow MAX_PATH),
# prebuilt libwebrtc copied to C:\lkw (patched abseil policy_checks.h: VS2019 allowed), NTDDI override
# (Windows SDK 19041 lacks NTDDI_WIN11_GE), static CRT (webrtc.lib is /MT). Usage: scripts/win-build-lw.sh build --release   (spike)
#        scripts/win-build-lw.sh build --release -p vsbl-rtc --features libwebrtc   (workspace crate; same env/target dir)
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
winuser="${WIN_USER:-$(cmd.exe /c "echo %USERNAME%" 2>/dev/null </dev/null | tr -d '\r\n')}"
dest="/mnt/c/Users/$winuser/vsbl-build/desktop-rs"
mkdir -p "$dest"
tar -C "$here" --exclude=./target --exclude=target -cf - . | tar -C "$dest" -xf -
args="$*"
case " $args " in *" -p "*|*" --manifest-path "*) manifest="";; *) manifest="--manifest-path spikes/rtc-libwebrtc/Cargo.toml";; esac
vscmake='C:\Program Files (x86)\Microsoft Visual Studio\2019\BuildTools\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin'
cd /mnt/c
cmd.exe /c "set PATH=%USERPROFILE%\\.cargo\\bin;$vscmake;%PATH% && set LK_CUSTOM_WEBRTC=C:\\lkw&& set CARGO_TARGET_DIR=C:\\t\\lw&& set RUSTFLAGS=-C target-feature=+crt-static&& set CXXFLAGS=-UNTDDI_VERSION -DNTDDI_VERSION=0x0A000007&& cd /d C:\\Users\\$winuser\\vsbl-build\\desktop-rs && cargo $args $manifest"
