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
npm version <patch|minor|major>   # every release needs a version bump, see "Releasing an update" below
npm run dist
```

Produces an NSIS installer, a `.blockmap`, and `latest.yml` under `release/`.
**The installer is unsigned** (Code signing is still out of scope — see
"What this means for users" below).

### Releasing an update

The packaged app checks `https://vmi3248034.contaboserver.net/download/latest.yml`
on every launch (via `electron-updater`, `build.publish` in `package.json`)
and silently downloads a newer version in the background, installing it the
next time the app quits normally — never forcing a restart mid-share, since
quitting already ends any share in progress.

For a real update to be detected, every release must:

1. Bump `version` in `package.json` (`npm version patch` etc.) — `latest.yml`
   embeds this version, and electron-updater only offers an update if it's
   newer than the running app's own `app.getVersion()`.
2. `npm run dist` (on Windows — NSIS packaging doesn't run under WSL/Linux).
3. Upload **all three** `release/` artifacts to the VPS's `vsbl-downloads/`
   directory (served at `/download/` by Caddy) -- not just the `.exe`:
   - `vsbl Setup <version>.exe`
   - `vsbl Setup <version>.exe.blockmap`
   - `latest.yml`

   A stale `latest.yml` left over from a previous version means installed
   apps won't see the new release at all, so it has to be overwritten every
   time, alongside the new installer.

### What this means for users

Because the installer has no code-signing certificate, Windows SmartScreen
will show an "Windows protected your PC" / unknown-publisher warning the
first time someone runs it, with the safe-looking primary action being
"Don't run". Users need to click "More info" and then "Run anyway" to
proceed past this warning. This is expected and will remain true until a
future change adds code signing — it is not a bug in the installer or the
app itself. (This applies to the initial install only; once running,
`electron-updater` replaces the app in place without re-showing this.)
