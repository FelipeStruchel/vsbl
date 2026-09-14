## Why

The browser-based host flow (Chrome's `getDisplayMedia`) is unreliable on Windows: system-audio
capture intermittently fails with `NotReadableError: Could not start audio source` when sharing
"Entire Screen" — confirmed live during the Task 10 VPS acceptance walk. A client-side fallback
(retry video-only) already ships as a stopgap, but it silently drops system audio instead of fixing
the capture path. The actual goal is a Windows screen-sharing experience competitive with a native
desktop app like Discord's, which needs two things the browser sandbox cannot give: reliable system
audio loopback, and the ability to exclude the host's own communication apps (Discord, Teams, Zoom,
Slack) from that captured audio so viewers don't hear duplicated/echoed voice-chat audio.

## What Changes

- New Windows-only Electron desktop app that wraps the existing room/signaling/WebRTC flow for the
  **host** role. Viewers keep using the existing web app; only host-side capture moves to the
  desktop app in this change.
- Custom screen/window source picker UI (Electron's `desktopCapturer.getSources()` has no native OS
  picker, unlike the browser's `getDisplayMedia`).
- Native Windows audio capture module using WASAPI process-loopback
  (`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`) in **exclude** mode: captures full system audio
  while excluding **one** communication-app process tree (in practice, Discord). The native exclude
  API targets a single process tree per capture session, so this change scopes exclusion to one app,
  not an arbitrary set — see design.md for why.
- Runtime process detection to identify known running communication apps (Discord, Microsoft Teams,
  Zoom, Slack) and pre-select the one to exclude (Discord if present), with the host able to pick a
  different detected app before sharing.
- **No microphone capture**: this app captures system-audio loopback only. Host voice/mic audio for
  talking to viewers is expected to go through the excluded communication app (e.g. Discord's own
  voice call) separately, not through vsbl.
- Reuse of the existing `PeerHub` / signaling client / wire-protocol modules from `web/` for the
  actual offer/answer/relay logic — the desktop app supplies a `MediaStream` (video from
  `desktopCapturer`, audio from the native module) into the same peer-connection code path, not a
  parallel implementation.
- Packaged as an **unsigned** Windows installer/`.exe` for this change. Code signing and
  auto-update are explicitly out of scope (follow-up work, not part of this change).
- **BREAKING**: none. This is additive — the existing browser-based host/viewer flow keeps working
  unchanged as the non-Windows / no-install path.

## Capabilities

### New Capabilities
- `desktop/native-windows-host`: the Electron desktop app's screen+audio capture pipeline for the
  host role on Windows — source selection, process-loopback audio capture with app exclusion, and
  handing the resulting `MediaStream` to the existing WebRTC peer layer.

### Modified Capabilities
(none — the web app's existing host/viewer flow and wire protocol are unchanged; the desktop app is
a new client that reuses them as-is)

## Impact

- New top-level directory (e.g. `desktop/`) housing the Electron main/preload/renderer code and the
  native Windows audio-capture addon (Windows-only native Node module).
- New build/packaging tooling (electron-builder or equivalent) and a Windows-only build path; no
  changes to `signaling/`, `coturn/`, `caddy/`, or the deploy stack.
- `web/`'s `PeerHub`, signaling client, and protocol types are consumed (imported/reused) by the
  desktop app, not modified — any change needed to make them reusable outside a browser `window`/DOM
  context is a design-time question to flag, not assumed here.
- New dependency surface: Electron, a native Node addon toolchain (e.g. node-gyp or a Rust/N-API
  binding) for the WASAPI process-loopback binding, and a Windows 10 Build 20348+ requirement (the
  minimum OS version for exclude-mode process loopback).
- Distribution: an unsigned installer means Windows SmartScreen shows an "unknown publisher" warning
  until a future change adds code signing.
