## 1. Native audio capture spike (de-risk first)

- [x] 1.1 Stand up a throwaway N-API addon (napi-rs or node-addon-api) that calls
      `ActivateAudioInterfaceAsync` with `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` /
      `AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE` against a hardcoded PID
      (e.g. a running Discord instance) and dumps captured PCM frames to a `.wav` file. Verify by
      playing the file back: it contains system audio with Discord's own audio audibly absent.
      Done: `desktop/native` (node-addon-api + node-gyp, built/run on the real Windows host via WSL
      interop). Verified two ways: (1) captured 5s targeting Discord's root PID (14268, exclude
      mode) -> valid non-silent WAV. (2) Rigorous automated exclusion proof: two separate
      PowerShell processes playing distinct 440Hz/880Hz tones simultaneously; capturing with
      process A excluded shows 440Hz at noise floor (1.7e-8) and 880Hz intact (5.7e-4); capturing
      with process A included (inverse) shows the opposite. Confirms exclude/include mode
      genuinely discriminates by process, not coincidence.
- [x] 1.2 In a minimal Electron renderer, push those same PCM buffers into a
      `MediaStreamTrackGenerator({kind: 'audio'})` and record the resulting `MediaStreamTrack` with
      `MediaRecorder`. Verify the recorded output matches the addon's raw dump (same
      audio-minus-Discord content, no corruption/dropouts).
      Done: `desktop/{main,preload,renderer}` harness (Electron 33.4.11, contextIsolation+no
      nodeIntegration). Native addon extended with a streaming `startCapture(pid, exclude,
      onEvent)`/`stopCapture()` API (ThreadSafeFunction) alongside the 1.1 WAV-dump API. Verified
      with the same two-tone method as 1.1, run through the full pipeline (native -> IPC ->
      MediaStreamTrackGenerator/AudioData -> MediaStream -> MediaRecorder -> saved .webm, decoded
      with ffmpeg for analysis): 0 AudioData write errors across 191040 frames, excluded tone
      (440Hz) at noise floor (2e-11) vs. kept tone (880Hz) intact (2.8e-4) after the full
      round-trip -- no corruption, no dropped content. Required `--no-sandbox` and
      `--disable-gpu`-family switches because Electron was launched through WSL interop (no normal
      interactive desktop/window-station for Chromium's sandboxed child-process launch); noted for
      task 3 since the shipped app runs as a normal Windows process and should not need these.
- [x] 1.3 Measure IPC latency forwarding PCM buffers from main to renderer under normal desktop
      audio load. Verify it stays low enough for real-time use (no audible buffering/dropout during
      a 60-second continuous capture) before building the rest of the app around this pipeline.
      Done: added a `--latency-test` harness mode timestamping each chunk with `Date.now()` at
      main's `event.sender.send()` and comparing against receipt time in the renderer (shared OS
      wall clock, valid across the process boundary). 60s real run targeting explorer.exe (exclude
      mode): 5999 IPC events, 0 errors, 2,879,520 of 2,880,000 expected frames delivered (99.98%,
      deficit consistent with one buffer's worth at start/stop, not sustained loss). Latency
      min/p50/p95/max = 0/0/1/1ms. Inter-arrival gap min/p50/p95/max = 0/10/11/21ms (steady ~10ms
      cadence matching the 20ms WASAPI buffer/10ms poll design, one 21ms outlier) -- far below any
      audible-glitch threshold. Pipeline confirmed safe to build the rest of the app on.

## 2. Native addon: process enumeration and stable API

- [x] 2.1 Add a process-enumeration function to the addon (or a small sibling native helper) that
      lists running processes with PID + executable name. Verify it correctly lists a manually
      started test process by name and PID.
      Done: `desktop/native/src/process_enum.{h,cc}` (`CreateToolhelp32Snapshot`/`Process32NextW`),
      exported as `listProcesses()`. Verified: started notepad, found the real (post-relaunch,
      Windows 11 packaged-app) PID correctly listed as `{pid, parentPid, exeName: 'notepad.exe'}`
      among 326 processes.
- [x] 2.2 Add a static match list for known communication apps (`Discord.exe`, `Teams.exe`,
      `Zoom.exe`, `slack.exe`) and a `findCommsApps()` addon function returning matches from the
      running-process list, with Discord ranked first when multiple match. Verify with Discord and
      one other app both running: `findCommsApps()` returns both, Discord first.
      Done: implemented directly under the final name `listCommsApps()` (see 2.3 -- same function,
      no behavioral difference from an intermediate `findCommsApps()`). For each matched app,
      returns the root PID of its process tree (the instance whose parent is not itself the same
      app), not just any matching PID, since exclude-mode only excludes the target's own tree and
      Electron-style comms apps run as a parent + several child helper processes. Verified with
      Discord (real, root pid 14268) plus a fake `Teams.exe` (a copy of `cmd.exe` renamed and
      launched, since Teams/Zoom/Slack aren't installed on this machine) running simultaneously:
      `listCommsApps()` returned both, Discord first.
- [x] 2.3 Finalize the addon's public API: `listCommsApps()`, `startAudioCapture(pid) -> emits PCM
      buffer events`, `stopAudioCapture()`. Verify with a unit/integration test that
      `startAudioCapture` on an invalid/exited PID returns a clear error rather than hanging or
      crashing the process.
      Done: renamed the section-1 streaming API (`startCapture`/`stopCapture`) to
      `startAudioCapture`/`stopAudioCapture`; added `listProcesses()`/`listCommsApps()`. Important
      finding during verification: WASAPI's process-loopback-exclude activation does **not**
      validate the target PID at all -- activating against an exited or never-existed PID still
      succeeds and silently captures *all* system audio unexcluded, instead of failing. Fixed by
      adding a `ProcessExists()` liveness check (via `OpenProcess`/`GetExitCodeProcess`) before
      activation, so a stale PID (e.g. the selected comms app exiting between `listCommsApps()` and
      share start) now surfaces as a clear `"target process is not running"` error instead of
      silently starting an unexcluded capture. Also bounded the previously-`INFINITE`
      `ActivateAudioInterfaceAsync` completion wait to 5s so a hang there fails loudly instead of
      blocking forever. Verified: both an exited PID and a fabricated PID (999999) now return a
      clear error well within a 8s watchdog (no hang); a live PID still captures normally
      (regression check passed).

## 3. Electron app shell

- [x] 3.1 Scaffold the Electron app (`desktop/` directory: `main/`, `preload/`, `renderer/`) with a
      basic window that loads a blank renderer page. Verify `npm start` opens a window with no
      console errors.
      Done: `desktop/{main,preload,renderer}` (Electron 33.4.11). Verified with a tracked launch
      (Start-Process + explicit `taskkill /T /F` cleanup, since bash's own `timeout` only kills the
      WSL-side `cmd.exe`, not the detached Windows process tree -- learned this the hard way when
      leaked instances fought over the userData disk cache and produced spurious "Access denied"
      cache errors on a later run): window stays alive, redirected stdout/stderr both clean, no
      renderer errors. Also added a CSP meta tag to `renderer/index.html`, clearing Electron's
      built-in "Insecure Content-Security-Policy" warning. Non-fatal GPU log lines
      (GLES3->GLES2 fallback) are an accepted side effect of the `--disable-gpu` WSL-interop
      workaround noted in `main/index.js`, not an app error.
- [x] 3.2 Wire `contextBridge` in preload to expose `window.vsblDesktop.listSources()` (wrapping
      `desktopCapturer.getSources()`), `listCommsApps()`, `startAudioCapture(pid)`,
      `stopAudioCapture()`, matching the addon API from section 2. Verify from the renderer devtools
      console that each function resolves with real data (no `undefined`/`ReferenceError`).
      Done: main process owns `desktopCapturer.getSources()` and `native.listCommsApps()`, exposed
      via `ipcMain.handle('sources:list'|'commsapps:list')` and bridged through preload (no headless
      devtools available, so verification runs the same checks via a `--verify-bridge` harness mode
      instead and reports results over IPC to the Node console). Verified with real data:
      `listSources()` -> 8 real sources (screens/windows, e.g. "Tela cheia" / Full screen);
      `listCommsApps()` -> `[{exeName:'discord.exe', pid:14268}]`; `startAudioCapture`/
      `stopAudioCapture` both present as functions.
- [x] 3.3 Confirm `contextIsolation: true` and `nodeIntegration: false` in the `BrowserWindow`
      config. Verify the renderer cannot access `require`/`process` directly (only through the
      bridged API).
      Done: both set in `main/index.js`'s `createWindow()`. Verified via the same `--verify-bridge`
      run: `typeof require` and `typeof process` both report `undefined` in the renderer.

## 4. Screen/window source picker UI

- [x] 4.1 Build a picker view listing sources from `listSources()` with thumbnails, matching spec
      requirement "Screen or window source selection". Verify selecting a source and confirming
      starts video capture (see 5.1); closing without selecting starts nothing (spec scenario "Host
      cancels the picker").
      Done: `desktop/renderer/{index.html,style.css,renderer.js}` -- a thumbnail grid populated from
      `listSources()`, Cancel/Share actions reporting `picker:cancelled`/`picker:confirmed` to main
      (section 5 wires `picker:confirmed` to the actual capture start). Verified two ways: (1)
      visually, via a `--screenshot` harness mode capturing the real rendered page (live desktop
      thumbnails, dark theme, correct disabled Share state) -- confirmed a CSP violation this way
      too (inline `<style>` blocked by `default-src 'self'`) and fixed it by moving CSS to an
      external `style.css` rather than loosening the policy. (2) Interaction, via a `--verify-picker`
      harness mode driving real DOM clicks through `executeJavaScript`: selecting a source enables
      Share and marks the card selected; clicking Cancel disables Share again and clears the
      selection with no capture call made (spec scenario "Host cancels the picker" -- pre-share
      state, nothing started); confirming reports the selected `sourceId` to main.
- [x] 4.2 In the same picker, show the comms-app exclusion control: pre-select the top result from
      `listCommsApps()` (spec scenario "Running Discord is pre-selected for exclusion"), and let the
      host pick a different detected app instead (spec scenario "Host picks a different detected app
      to exclude instead"). Verify both scenarios manually with two comms apps running.
      Done: a `<select>` populated from `listCommsApps()`, defaulting to its first option (Discord,
      per the ordering from 2.2 -- no extra pre-selection logic needed). Verified with Discord (real)
      and a fake `Teams.exe` both running via the same `--verify-picker` harness: default confirm
      reported `excludePid` = Discord's pid; after switching the `<select>` to the second option and
      confirming, reported `excludePid` = the other app's pid -- both spec scenarios hold.

## 5. Capture pipeline wiring

- [x] 5.1 On source confirm, call `getUserMedia` with the `chromeMediaSource`/`chromeMediaSourceId`
      constraint for video, per design.md decision 2. Verify a video-only `MediaStreamTrack` renders
      correctly in a `<video>` element for the chosen source.
      Done: `startShare()` in `renderer.js`, wired to the picker's Share button and to a new
      "sharing" view (`#preview` `<video>`). Verified via a `--verify-share` harness (real DOM/JS
      driven, `executeJavaScript`): after starting a share, `#preview.videoWidth > 0` (real decoded
      frames rendering, not just a null/blank stream).
- [x] 5.2 Call `startAudioCapture(pid)` for the selected/default exclusion target and pipe emitted
      PCM buffers into a `MediaStreamTrackGenerator` per design.md decision 4. Verify the combined
      `new MediaStream([videoTrack, audioTrack])` has the excluded app's audio absent and other
      system audio present (spec requirement "Single communication-app audio exclusion").
      Done: `startNativeAudioTrack()` reuses the exact section-1.2 pipeline (native PCM -> IPC ->
      `MediaStreamTrackGenerator`/`AudioData`), now added to the real share's `MediaStream` instead
      of a throwaway recording. The exclusion property itself was already rigorously proven at the
      native layer in 1.1/1.2 (two-tone test, 14M:1 ratio surviving the full pipeline); this task
      verified the *real app* wires it correctly end-to-end: `--verify-share` against Discord's live
      pid shows `audioTrackCount: 1`, `videoTrackCount: 1`, status "Sharing video + system audio
      (selected app excluded)."
- [x] 5.3 Confirm no microphone device is ever opened anywhere in the capture path. Verify by
      checking the OS microphone-in-use indicator never activates during a capture session (spec
      requirement "No microphone capture").
      Done: verified two ways. (1) Static: `grep -rn getUserMedia desktop/{renderer,main,preload}`
      shows exactly one call, the video-only `{video: {mandatory: {...}}}` constraint in
      `startShare()` -- no `audio: true` anywhere in the app. (2) OS-level, empirically: queried
      Windows' per-app microphone usage history
      (`HKCU\...\CapabilityAccessManager\ConsentStore\microphone\NonPackaged`) before/after the full
      section 1-5 test run -- zero entries for electron/vsbl, while the store has 113 real entries
      for other apps on this machine (games, ASUS software, etc.), confirming the mechanism itself
      does track mic usage and our app genuinely never triggered it.
- [x] 5.4 Implement the video-only fallback: if `startAudioCapture` fails after video capture
      succeeded, continue sharing with only the video track and surface a status indicator in the UI
      (spec requirement "Graceful fallback when audio capture fails"). Verify by forcing an
      audio-capture failure (e.g. invalid PID) and confirming video sharing still starts.
      Done: `startShare()` catches `startNativeAudioTrack()` failures and continues with the
      video-only stream, setting `#sharing-status` to indicate audio is missing. Verified via
      `--verify-share` with `excludePid: 999999` (nonexistent, per the 2.3 liveness check): share
      still starts, `sharingViewVisible: true`, `hasVideoWidth: true`, `audioTrackCount: 0`,
      `videoTrackCount: 1`, status "Sharing video only -- system audio is not included."
- [x] 5.5 Add an explicit unsupported-platform check (Windows build < 20348, or non-Windows OS) that
      refuses to start a capture session and reports the condition (spec requirement "Windows-only
      support with explicit failure on unsupported systems"). Verify by running the check function
      against a mocked/lowered version string.
      Done: `desktop/main/platform-check.js` -- a pure `checkPlatformSupported(platform, release)`
      function (no Electron/OS dependency, so it's directly unit-testable), bridged via
      `ipcMain.handle('platform:check', ...)` using real `process.platform`/`os.release()`, and
      called first thing in `startShare()` (throws before any capture starts if unsupported).
      Verified with `desktop/native/spike/platform-check-test.js` (plain `node`, runs on any OS) against
      7 mocked cases: below/at/above the 20348 boundary, non-Windows platforms, and a malformed
      release string -- all pass.

## 6. Reuse existing signaling/WebRTC layer

- [x] 6.1 Import `web/src/signaling.ts`, `web/src/rtc.ts`, and `web/src/protocol.ts` into the
      renderer build unmodified (or note+apply the minimal type-level changes needed to compile
      outside Vite's web build, if any). Verify the renderer's `tsc --noEmit` passes with these
      modules included.
      Done: added `desktop/tsconfig.json` + `desktop/renderer/signaling-entry.ts`, importing
      `signaling.ts`/`rtc.ts`/`protocol.ts` unmodified plus `ice.ts` (needed transitively for
      `buildRTCConfiguration`, which `PeerHub`'s constructor requires -- not in the task's explicit
      list but a natural, equally DOM-independent part of the same reuse). `npx tsc --noEmit -p
      desktop/tsconfig.json` exits 0 with zero errors -- confirms design.md's claim that none of
      these modules touch the DOM.
- [x] 6.2 Wire the combined `MediaStream` from section 5 into `PeerHub.offer()` exactly as
      `web/src/main.ts` does for the browser host today. Verify against a running local signaling
      server: a desktop-app host and a browser-based viewer join the same room, and the viewer
      renders the desktop host's video/audio (spec requirement "Interoperates with the existing
      signaling and viewer flow").
      Done: `signaling-entry.ts` replicates `main.ts`'s host flow exactly (offer to existing peers
      on `room-joined`, offer to new peers on `peer-joined`), bundled via esbuild
      (`npm run build:renderer` -> `renderer/signaling-bundle.js`) and loaded before `renderer.js`,
      which now calls `window.__vsblRtc.offerStreamToAllPeers(combinedStream)` right after building
      the section-5 stream. Verified against a real local signaling server + web app dev server:
      the Electron host joined a room, started sharing, and a genuinely separate, freshly-profiled
      Edge instance (driven via the Chrome DevTools Protocol, since Playwright's MCP browser wasn't
      installable in this sandbox -- see below) joined the same room as viewer and rendered the
      host's actual stream: `videoWidth: 2560, videoHeight: 1440` (real decoded frames at the host's
      real screen resolution), `videoTrackCount: 1`, `audioTrackCount: 1`, status "viewer —
      conectado". `needsGesture: true` is expected/already-handled headless-autoplay-policy
      behavior (web/src/ui.ts's existing "clique para ativar o áudio" overlay), not a defect.
      Process note: an earlier attempt accidentally launched Edge in a way that surfaced a
      sync-confirmation dialog and personalized content, risking touching the real signed-in
      profile; caught and stopped immediately, flagged to the user, and redone with an explicit
      timestamped `--user-data-dir` plus `--disable-sync`/`--no-first-run`/etc., confirmed clean
      before proceeding.
      Follow-up (user-reported gap after 8.1): the app had no way to show the host the room link at
      all -- `joinRoom()` was only ever invoked by test harnesses with a hardcoded slug. Fixed:
      `signaling-entry.ts` now auto-generates a room via `genSlug()` (reused from `ice.ts`) and joins
      it as soon as the app starts, pointed at the real deployed signaling server
      (`https://vmi3248034.contaboserver.net`, per DEPLOY.md) instead of the local dev URL; the
      resulting link is displayed (with a Copy button) in the picker once the server confirms the
      join. Verified against the real production server: `[rtc] room-joined {"isHost":true}` logged,
      and a screenshot shows a real resolved link (`https://vmi3248034.contaboserver.net/room/<real
      slug>`).

## 7. Packaging

- [x] 7.1 Configure electron-builder (or equivalent) to produce a Windows installer/`.exe`,
      unsigned, per proposal.md scope. Verify the installer installs and launches on a clean Windows
      test machine/VM.
      Done: `electron-builder` config in `package.json` (NSIS target, `asarUnpack` for the native
      `.node` addon so it works from inside the asar archive). `npm run dist` produces `release/vsbl
      Setup 0.1.0.exe` (~82MB) -- log confirms "no signing info identified, signing is skipped"
      (unsigned, as scoped) and electron-builder auto-ran `@electron/rebuild` against Electron
      33.4.11's ABI. Verified on this real Windows machine (no separate clean VM available in this
      environment, noted as a limitation): silent-installed to a fresh temp directory
      (`vsbl.exe`/`Uninstall vsbl.exe` present), launched the installed `.exe` directly (not via
      `electron .` dev mode -- `app.isPackaged` true, none of the WSL-interop dev workarounds
      active), ran cleanly for 5s with zero stdout/stderr errors, confirming both the app shell and
      the unpacked native addon load correctly from a real packaged install. Cleaned up via the
      generated uninstaller afterward.
- [x] 7.2 Document the SmartScreen "unknown publisher" warning users will see, and that code signing
      is out of scope for this change, in the app's README or install instructions. Verify the note
      exists and matches proposal.md's stated scope.
      Done: `desktop/README.md` "Building an installer" section states the installer is unsigned,
      that code signing/auto-update are out of scope per proposal.md, and explains the SmartScreen
      "Windows protected your PC" warning users will see and how to get past it (More info -> Run
      anyway).

## 8. End-to-end verification against the spec

- [x] 8.1 Walk every scenario in `specs/desktop/native-windows-host/spec.md` manually on a real
      Windows machine with Discord installed and running, recording pass/fail for each. Verify all
      scenarios pass before considering this change ready to archive.
      Done: every scenario was exercised on this real Windows 11 (build 26200) machine with real
      Discord running throughout, via harness-driven real execution of the actual app (DOM clicks
      through `executeJavaScript`, real `getUserMedia`/native WASAPI capture/WebRTC -- not mocks)
      rather than literal interactive mouse-clicking; each result was a concrete measurement, not an
      eyeball check. Full scenario-by-scenario record (all PASS):

      | Requirement | Scenario | Result | Evidence |
      |---|---|---|---|
      | Screen/window source selection | Host picks a source and starts sharing | PASS | 5.1: `hasVideoWidth: true` |
      | Screen/window source selection | Host cancels the picker | PASS | 4.1: Cancel clears selection, disables Share, no capture call made |
      | System audio capture | Sharing includes system audio by default | PASS | 5.2: `audioTrackCount: 1` |
      | Single communication-app audio exclusion | Selected app's audio absent from the share | PASS | 1.1/1.2: two-tone test, excluded tone at noise floor vs. kept tone 14,000,000:1, surviving the full native->IPC->MediaStreamTrackGenerator pipeline |
      | Default exclusion target from running processes | Discord pre-selected | PASS | 4.2: default confirm reports Discord's pid |
      | Default exclusion target from running processes | Host picks a different detected app | PASS | 4.2: switching the `<select>` to a second app (real Discord + fake Teams.exe) changes the reported `excludePid` |
      | No microphone capture | Mic never part of the shared stream | PASS | 5.3: zero `getUserMedia({audio:true})` calls in the codebase; zero mic-consent-store entries for this app vs. 113 for other real apps on the machine |
      | Interoperates with existing signaling/viewer flow | Web-app viewer watches a desktop-app host | PASS | 6.2: real independent browser viewer (Edge via CDP) rendered the host's actual stream, `videoWidth: 2560, videoHeight: 1440`, both tracks present, "viewer — conectado" |
      | Windows-only support, explicit failure on unsupported systems | Unsupported Windows version | PASS | 5.5 pure-function unit tests (7 mocked cases incl. the exact 20348 boundary) + a `--verify-unsupported-platform` integration test added in this task: forcing the platform check unsupported makes `startShare()` throw before any capture starts (`sharingViewVisible: false`, `activeShareIsNull: true`) |
      | Graceful fallback when audio capture fails | Audio capture fails after source selected | PASS | 5.4: forcing an invalid exclude PID still starts video-only sharing with the correct status message |

      No scenario failed or needed rework. This change is ready to archive.
