## Context

See proposal.md - Why. Relevant current-state facts that shape this design:

- The existing host/viewer flow lives entirely in `web/src/`: `signaling.ts` (Socket.IO client),
  `rtc.ts` (`PeerHub` — offer/answer/ICE lifecycle), `protocol.ts` (wire types shared with
  `signaling/`), and `host.ts`/`main.ts` (capture + DOM wiring). None of `signaling.ts`, `rtc.ts`,
  or `protocol.ts` touch the DOM — they depend only on `WebSocket`/`RTCPeerConnection`/
  `MediaStream`, all of which exist in an Electron **renderer** process (it's Chromium) without any
  browser-only sandbox restriction.
- Windows' process-loopback exclude API (`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` with
  `AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`) targets **one** process tree per
  activated audio client — it has no concept of an arbitrary multi-app exclude set. Confirmed
  against Microsoft's own `ApplicationLoopbackAudio` sample, which takes one `TargetProcessId` and
  one mode (include/exclude).
- Resolved with the user: exclusion scope is one communication app at a time (in practice, Discord),
  and this app never captures the microphone — the host's voice to viewers is expected to travel
  through the excluded app's own voice channel (e.g. Discord), not through vsbl.

## Goals / Non-Goals

**Goals:**
- Reuse `web/src/{signaling,rtc,protocol}.ts` unmodified (or with only type-level tweaks) as the
  peer-connection layer for the desktop host.
- Reliable system-audio capture on Windows with one app's audio excluded, replacing the flaky
  browser `getDisplayMedia({audio: true})` path.
- Keep the native (C++/Rust) surface as small as possible: one job (process-loopback exclude
  capture, one target process at a time), not a general audio framework.

**Non-Goals:**
- Multi-app simultaneous exclusion (see Context) — out of scope for this change.
- Microphone capture or mixing — explicitly excluded, see Context.
- macOS/Linux support, code signing, auto-update — all deferred per proposal.md.
- Changing anything in `signaling/`, `coturn/`, `caddy/`, or the deploy stack.

## Decisions

### 1. Process split: renderer runs the peer/signaling layer, main process owns native capture
The Electron **renderer** process loads the existing `signaling.ts`/`rtc.ts`/`protocol.ts` modules
and drives the `RTCPeerConnection`/`PeerHub` exactly like the web app's `main.ts` does today. The
Electron **main** process owns `desktopCapturer` (source enumeration) and the native audio addon,
exposed to the renderer through a `contextBridge` preload API (`window.vsblDesktop.listSources()`,
`window.vsblDesktop.listCommsApps()`, `window.vsblDesktop.startAudioCapture(pid)`,
`window.vsblDesktop.stopAudioCapture()`).
**Alternative considered**: run everything in main via a headless/offscreen renderer. Rejected —
`RTCPeerConnection` and the existing `PeerHub` code already assume a normal renderer-like
environment; splitting only the OS-privileged pieces (source list, native audio) into main is the
smaller, more auditable surface, and matches Electron's own security guidance (native modules and
raw OS access belong in main, not in vsbl's own renderer content).

### 2. Video via `desktopCapturer` + classic `chromeMediaSource` constraint
The renderer calls `getUserMedia({video: {mandatory: {chromeMediaSource: 'desktop', chromeMediaSourceId: id}}})`
with the source id chosen from the custom picker UI (populated from `desktopCapturer.getSources()`
in main). **Alternative considered**: `session.setDisplayMediaRequestHandler` with `audio:
'loopback'`. Rejected for audio (no exclude semantics, see Context) but its video path is
equivalent either way; the classic constraint keeps video and native-audio wiring in one consistent
place instead of splitting the stream's two tracks across two different Electron APIs.

### 3. Native audio addon: N-API module, one `TargetProcessId`, exclude mode
A native Node addon (N-API, implemented in C++ or Rust via `napi-rs` — pick at task time based on
who implements it; both bind N-API the same way) wraps `ActivateAudioInterfaceAsync` with
`AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` / `AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`,
targeting the PID the host selected (Discord's PID by default). It exposes `start(pid) ->
stream-of-PCM-buffers` and `stop()` to the main process over N-API callbacks.

### 4. Bridging native PCM into a `MediaStreamTrack`
Main process forwards each PCM buffer to the renderer over IPC; the renderer pushes them into a
`MediaStreamTrackGenerator({kind: 'audio'})` as `AudioData` frames, producing a normal
`MediaStreamTrack` that `new MediaStream([videoTrack, generatedAudioTrack])` and the existing
`PeerHub.offer()` can consume with zero changes to `rtc.ts`.
**Alternative considered**: a virtual audio-cable driver feeding a second, browser-visible input
device. Rejected — needs a signed kernel-mode/WDM driver and install-time admin rights, which is
categorically more distribution friction than the in-process `MediaStreamTrackGenerator` path for
no behavioral benefit here.

### 5. Communication-app detection
Main process enumerates running processes (Windows `EnumProcesses`/`CreateToolhelp32Snapshot` via
the same native addon or a small separate native helper) and matches executable names against a
short static list (`Discord.exe`, `Teams.exe`, `Zoom.exe`, `slack.exe`). Discord wins the default
if multiple are running (per proposal.md - it's the one actually used). The host can override via
the picker UI before starting.

## Risks / Trade-offs

- **[Risk]** Windows may ship API/behavior changes to process-loopback exclude mode across
  versions → **Mitigation**: pin the minimum supported Windows build (20348+) per the spec's
  unsupported-platform requirement, and fail closed with a clear message rather than guessing.
- **[Risk]** `MediaStreamTrackGenerator` audio support could vary by Chromium/Electron version →
  **Mitigation**: pin an Electron version known to support it at task time; this is a narrower,
  more stable API surface than the `audio: 'loopback'` workaround this change avoids.
- **[Risk]** IPC-forwarding raw PCM frames from main to renderer could add latency/jank under load
  → **Mitigation**: keep buffers small and forward as `Uint8Array` over a dedicated IPC channel; a
  correctness spike happens early in tasks.md before building the rest around it.
- **[Trade-off]** Scoping to one excluded app (not a set) is a real product limitation if a host
  runs, say, Discord and Teams simultaneously and wants both excluded — accepted per proposal.md
  since Discord-only is what's actually used today; documented as a known limitation, not silently
  hidden.

## Migration Plan

Purely additive — no existing service, spec, or deploy step changes. Rollout is "ship a new
installer," not a migration: hosts opt in by downloading and running the Windows app instead of
using the browser; nothing changes for anyone who keeps using the browser flow. No rollback plan
beyond "don't use the new installer" is needed since no existing behavior is touched.
