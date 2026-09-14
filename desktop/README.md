# vsbl desktop (Windows host app)

Native Windows Electron app for the host role: reliable system-audio capture
(with the host's own communication app excluded) plus screen/window
selection, reusing `web/`'s signaling and WebRTC layer unchanged. Viewers
keep using the browser app; only hosting moves here. See
`openspec/changes/native-windows-host-app/` for the full proposal, design,
and spec.

## Requirements

- Windows 10 build 20348 or later (required for
  `AUDIOCLIENT_PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE`; the app
  checks this at share-start time and refuses to run on older builds).
- Node.js and a C++ toolchain (MSVC via Visual Studio Build Tools) to build
  the native audio-capture addon in `native/`.

## Development

```
npm install
npm run build:renderer   # bundles renderer/signaling-entry.ts (reuses web/src/{signaling,rtc,protocol,ice}.ts)
npm start                # electron .
```

`native/` is a separate native addon package (WASAPI process-loopback capture
+ process enumeration) built via `node-gyp`; see `native/binding.gyp`. Build
it with `npm install && npm run build` inside `native/` before running the
app.

## Building an installer

```
npm run dist
```

Produces an NSIS installer under `release/`. **The installer is unsigned.**
Code signing and auto-update are explicitly out of scope for this change
(see proposal.md's "Impact" section) — planned as follow-up work.

### What this means for users

Because the installer has no code-signing certificate, Windows SmartScreen
will show an "Windows protected your PC" / unknown-publisher warning the
first time someone runs it, with the safe-looking primary action being
"Don't run". Users need to click "More info" and then "Run anyway" to
proceed past this warning. This is expected and will remain true until a
future change adds code signing — it is not a bug in the installer or the
app itself.
