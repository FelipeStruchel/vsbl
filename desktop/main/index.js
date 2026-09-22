const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, clipboard, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { autoUpdater } = require('electron-updater');
const native = require('../native/index.js');
const { checkPlatformSupported } = require('./platform-check');

// DEV-ENVIRONMENT WORKAROUND, not a shipped-app concern: this whole project
// is being developed and verified by launching Electron on the Windows host
// through WSL interop (cmd.exe/powershell.exe spawned from WSL), which has
// no normal interactive desktop/window-station for Chromium's sandboxed
// child-process launch to use -- renderer/GPU processes fail with
// launch-failed/exitCode 18 otherwise. A real user launching the packaged
// installer from a normal interactive Windows session should not hit this;
// revisit whether this block is still needed once section 7 packaging is
// tested that way instead of via WSL interop.
if (!app.isPackaged) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('disable-gpu-compositing');
  app.commandLine.appendSwitch('disable-software-rasterizer');
  app.commandLine.appendSwitch('in-process-gpu');
  app.commandLine.appendSwitch('no-sandbox');
}

const isHarnessMode =
  process.argv.includes('--test') ||
  process.argv.includes('--latency-test') ||
  process.argv.includes('--verify-bridge') ||
  process.argv.includes('--verify-picker') ||
  process.argv.includes('--verify-share') ||
  process.argv.includes('--verify-e2e') ||
  process.argv.includes('--verify-unsupported-platform') ||
  process.argv.includes('--verify-source-refresh') ||
  process.argv.includes('--verify-room-password') ||
  process.argv.includes('--screenshot');
if (isHarnessMode) {
  // Avoid clashing with any other Electron instance's default profile dir
  // (and the disk-cache permission errors that caused) when run repeatedly.
  app.setPath('userData', path.join(os.tmpdir(), 'vsbl-desktop-test-' + Date.now()));
}

// Three fixed window presets (spec §4.2). "setup" restores whatever size
// the user last resized it to there (savedSetupBounds); "compact" and
// "expanded" are fixed. Background throttling is tied to the same
// transition (spec §4.6): timers (the signaling heartbeat, metrics
// polling, the audio meter) must keep running at full rate while the
// window is covered by a game or minimized during a live share, which
// Chromium's default throttling would otherwise slow down.
const WINDOW_MODES = {
  setup: { width: 1000, height: 640, minWidth: 860, minHeight: 560, resizable: true },
  compact: { width: 380, height: 230, minWidth: 380, minHeight: 230, resizable: false },
  expanded: { width: 960, height: 620, minWidth: 760, minHeight: 520, resizable: true },
};

let currentWindowMode = 'setup';
let savedSetupBounds = null;

function applyWindowMode(win, mode) {
  const config = WINDOW_MODES[mode];
  if (!config) throw new Error(`unknown window mode: ${mode}`);

  if (currentWindowMode === 'setup' && mode !== 'setup') {
    savedSetupBounds = win.getBounds();
  }

  win.setResizable(config.resizable);
  win.setMinimumSize(config.minWidth, config.minHeight);

  const targetWidth = mode === 'setup' && savedSetupBounds ? savedSetupBounds.width : config.width;
  const targetHeight = mode === 'setup' && savedSetupBounds ? savedSetupBounds.height : config.height;

  // Keep the top-left corner in place, but never let the window end up
  // partly or fully off-screen after a size change.
  const display = screen.getDisplayMatching(win.getBounds());
  const wa = display.workArea;
  const [curX, curY] = win.getPosition();
  const x = Math.min(Math.max(curX, wa.x), wa.x + wa.width - targetWidth);
  const y = Math.min(Math.max(curY, wa.y), wa.y + wa.height - targetHeight);

  win.setBounds({ x, y, width: targetWidth, height: targetHeight });
  win.webContents.setBackgroundThrottling(mode === 'setup');
  currentWindowMode = mode;
  return { width: targetWidth, height: targetHeight };
}

ipcMain.handle('window:set-mode', (event, mode) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return { width: 0, height: 0 };
  return applyWindowMode(win, mode);
});

function createWindow() {
  // Removes the default File/Edit/View/Window/Help menu bar -- this app has
  // no use for it (no text editing, no window-menu commands) and it just
  // adds visual clutter above the picker/sharing UI.
  Menu.setApplicationMenu(null);

  const win = new BrowserWindow({
    show: !isHarnessMode,
    // The packaged .exe has the icon embedded via electron-builder's win.icon
    // config, but the *running window's* taskbar/Alt+Tab icon is a separate
    // runtime property Electron doesn't infer from that automatically --
    // without this it falls back to a generic icon while the app is running.
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Lets the renderer pause the audio meter and metrics polling instead of
  // burning CPU next to whatever the user is sharing (spec §4.6) -- covers
  // both minimize/restore and hide/show (e.g. Alt+Tab-away on some window
  // managers fires hide, not minimize).
  win.on('minimize', () => win.webContents.send('window:visibility', false));
  win.on('restore', () => win.webContents.send('window:visibility', true));
  win.on('hide', () => win.webContents.send('window:visibility', false));
  win.on('show', () => win.webContents.send('window:visibility', true));

  return win;
}

ipcMain.on('audio:start', (event, pid, exclude) => {
  try {
    native.startAudioCapture(pid, exclude, (samples, frameCountOrError) => {
      if (!event.sender.isDestroyed()) {
        // sentAtMs lets the renderer measure main->renderer IPC latency
        // (task 1.3) using the shared OS wall clock (Date.now() is
        // synchronized across processes on the same machine, unlike
        // process.hrtime which is relative to each process's own start).
        event.sender.send('audio:event', samples, frameCountOrError, Date.now());
      }
    });
  } catch (err) {
    event.sender.send('audio:event', null, String((err && err.message) || err), Date.now());
  }
});

ipcMain.on('audio:stop', () => {
  native.stopAudioCapture();
});

ipcMain.handle('save:file', (_event, filePath, arrayBuffer) => {
  fs.writeFileSync(filePath, Buffer.from(arrayBuffer));
  return true;
});

// desktopCapturer is main-process-only; the renderer reaches it exclusively
// through this bridged, contextIsolation-safe IPC call (design.md decision 1).
ipcMain.handle('sources:list', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['window', 'screen'],
    thumbnailSize: { width: 480, height: 270 },
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    thumbnailDataUrl: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
  }));
});

ipcMain.handle('commsapps:list', () => native.listCommsApps());

// --verify-unsupported-platform forces this to report unsupported, to test
// the real startShare() integration end-to-end (not just the pure function
// in isolation -- see platform-check-test.js for that) without needing an
// actual pre-20348 Windows machine.
ipcMain.handle('platform:check', () =>
  process.argv.includes('--verify-unsupported-platform')
    ? { supported: false, reason: 'mocked unsupported for --verify-unsupported-platform' }
    : checkPlatformSupported(process.platform, os.release())
);

ipcMain.on('clipboard:write', (_event, text) => {
  clipboard.writeText(String(text));
});

ipcMain.on('picker:cancelled', () => {
  console.log('[picker] cancelled');
});
ipcMain.on('picker:confirmed', (_event, selection) => {
  console.log('[picker] confirmed', JSON.stringify(selection));
});
ipcMain.on('share:started', (_event, info) => {
  console.log('[share] started', JSON.stringify(info));
});
ipcMain.on('share:failed', (_event, message) => {
  console.error('[share] failed', message);
});

app.whenReady().then(() => {
  const win = createWindow();

  const args = process.argv.slice(2);

  win.webContents.on('console-message', (_event, _level, message) => {
    console.log('[renderer]', message);
  });

  // Self-hosted update check (electron-builder's "generic" provider, served
  // from the same VPS/Caddy that hosts the installer download -- see
  // package.json's build.publish). Scoped to a real packaged run, same as
  // the harness guards below: an unpacked dev run has no update feed to
  // check, and a harness run must never make a network call or pop an OS
  // notification mid-test. autoDownload/autoInstallOnAppQuit default to
  // true, so this downloads silently in the background and installs on the
  // next normal quit -- never forcing a restart mid-session. Quitting
  // already ends any active share, so "install on quit" can never
  // interrupt one.
  if (!isHarnessMode && app.isPackaged) {
    autoUpdater.on('error', (err) => {
      console.error('[update] error', (err && err.message) || err);
    });
    setTimeout(() => {
      autoUpdater.checkForUpdatesAndNotify().catch((err) => {
        console.error('[update] checkForUpdatesAndNotify failed', (err && err.message) || err);
      });
    }, 10_000);
  }

  // These exist purely so a harness run fails loudly and exits instead of
  // hanging: any renderer error/rejection, GPU crash, or failed navigation
  // aborts the run. They must stay scoped to isHarnessMode -- registered
  // unconditionally, they turn any ordinary renderer hiccup (e.g. an
  // unhandled promise rejection from a WebRTC negotiation quirk) into the
  // real, shipped app silently vanishing on a real user's machine with no
  // dialog and no restart, which is exactly what happened here.
  if (isHarnessMode) {
    ipcMain.once('test:done', (_event, info) => {
      console.log('TEST_DONE', JSON.stringify(info));
      app.quit();
    });
    ipcMain.once('test:error', (_event, message) => {
      console.error('TEST_ERROR', message);
      app.exit(1);
    });
    win.webContents.on('render-process-gone', (_event, details) => {
      console.error('RENDER_PROCESS_GONE', JSON.stringify(details));
      app.exit(1);
    });
    win.webContents.on('did-fail-load', (_event, code, description) => {
      console.error('DID_FAIL_LOAD', code, description);
      app.exit(1);
    });
  }

  // Harness mode: `electron . -- --test <pid> <durationMs> <outPath> [exclude]`
  // drives the section-1.2 MediaStreamTrackGenerator spike non-interactively.
  const testIndex = args.indexOf('--test');
  if (testIndex !== -1) {
    const pid = Number(args[testIndex + 1]);
    const durationMs = Number(args[testIndex + 2]);
    const outPath = args[testIndex + 3];
    const exclude = args[testIndex + 4] !== 'false';

    win.webContents.once('did-finish-load', () => {
      console.log('did-finish-load fired, sending test:run');
      win.webContents.send('test:run', { pid, exclude, durationMs, outPath });
    });
    return;
  }

  // Harness mode: `electron . -- --latency-test <pid> <durationMs> [exclude]`
  // drives the section-1.3 main->renderer IPC latency measurement.
  const latencyIndex = args.indexOf('--latency-test');
  if (latencyIndex !== -1) {
    const pid = Number(args[latencyIndex + 1]);
    const durationMs = Number(args[latencyIndex + 2]);
    const exclude = args[latencyIndex + 3] !== 'false';

    win.webContents.once('did-finish-load', () => {
      console.log('did-finish-load fired, sending latency:run');
      win.webContents.send('latency:run', { pid, exclude, durationMs });
    });
    return;
  }

  // Harness mode: `electron . -- --verify-bridge` drives the section-3.2/3.3
  // check that every bridged API resolves with real data and that the
  // renderer has no direct require/process access.
  if (args.includes('--verify-bridge')) {
    win.webContents.once('did-finish-load', () => {
      console.log('did-finish-load fired, sending verify:run');
      win.webContents.send('verify:run');
    });
    return;
  }

  // Harness mode: `electron . -- --screenshot <outPath>` saves a PNG of the
  // rendered picker for visual review.
  const screenshotIndex = args.indexOf('--screenshot');
  if (screenshotIndex !== -1) {
    const outPath = args[screenshotIndex + 1];
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 3000));
        const image = await win.webContents.capturePage();
        fs.writeFileSync(outPath, image.toPNG());
        console.log('TEST_DONE', JSON.stringify({ savedTo: outPath }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-picker` drives real DOM clicks
  // (via executeJavaScript) against the picker to verify the spec scenarios:
  // source selection enabling Share, Cancel returning to the pre-share state
  // with nothing started, and switching the exclusion target before sharing.
  if (args.includes('--verify-picker')) {
    const events = [];
    ipcMain.on('picker:cancelled', () => events.push({ type: 'cancelled' }));
    ipcMain.on('picker:confirmed', (_e, selection) => events.push({ type: 'confirmed', selection }));

    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const initialShareDisabled = await win.webContents.executeJavaScript(
          `document.getElementById('share-btn').disabled`
        );

        await win.webContents.executeJavaScript(`document.querySelector('.source-card').click()`);
        const afterSelectEnabled = await win.webContents.executeJavaScript(
          `!document.getElementById('share-btn').disabled`
        );
        const hasSelectedClass = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card.selected') !== null`
        );

        await win.webContents.executeJavaScript(`document.getElementById('cancel-btn').click()`);
        const afterCancelDisabled = await win.webContents.executeJavaScript(
          `document.getElementById('share-btn').disabled`
        );
        const noSelectedAfterCancel = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card.selected') === null`
        );

        await win.webContents.executeJavaScript(`document.querySelector('.source-card').click()`);
        const optionCount = await win.webContents.executeJavaScript(
          `document.getElementById('exclude-select').options.length`
        );
        let switchedTo = null;
        if (optionCount > 1) {
          switchedTo = await win.webContents.executeJavaScript(`
            (() => {
              const sel = document.getElementById('exclude-select');
              sel.selectedIndex = 1;
              sel.dispatchEvent(new Event('change'));
              return sel.value;
            })()
          `);
        }
        await win.webContents.executeJavaScript(`document.getElementById('share-btn').click()`);

        await new Promise((resolve) => setTimeout(resolve, 200));

        console.log(
          'TEST_DONE',
          JSON.stringify({
            initialShareDisabled,
            afterSelectEnabled,
            hasSelectedClass,
            afterCancelDisabled,
            noSelectedAfterCancel,
            optionCount,
            switchedTo,
            events,
          })
        );
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-share <goodPid>` drives the
  // section-5 capture pipeline end-to-end: a normal share with real video +
  // audio, then the 5.4 video-only fallback path with a bad exclude PID.
  const verifyShareIndex = args.indexOf('--verify-share');
  if (verifyShareIndex !== -1) {
    const goodPid = Number(args[verifyShareIndex + 1]);

    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const firstSourceId = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card').dataset.sourceId`
        );

        // Normal path: real video + real (excluded) audio.
        await win.webContents.executeJavaScript(
          `window.startShare({ sourceId: ${JSON.stringify(firstSourceId)}, excludePid: ${goodPid} })`
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const normalResult = await win.webContents.executeJavaScript(`
          ({
            sharingViewVisible: !document.getElementById('sharing-view').hidden,
            hasVideoWidth: document.getElementById('preview').videoWidth > 0,
            audioTrackCount: window.__activeShare.stream.getAudioTracks().length,
            videoTrackCount: window.__activeShare.stream.getVideoTracks().length,
            statusText: document.getElementById('sharing-status').textContent,
          })
        `);
        await win.webContents.executeJavaScript(`window.stopShare()`);
        await new Promise((resolve) => setTimeout(resolve, 300));

        const backToPicker = await win.webContents.executeJavaScript(
          `!document.getElementById('picker-view').hidden && document.getElementById('sharing-view').hidden`
        );

        // 5.4 fallback path: bad exclude PID must not abort the share.
        await win.webContents.executeJavaScript(
          `window.startShare({ sourceId: ${JSON.stringify(firstSourceId)}, excludePid: 999999 })`
        );
        await new Promise((resolve) => setTimeout(resolve, 6500)); // > 5s activation timeout

        const fallbackResult = await win.webContents.executeJavaScript(`
          ({
            sharingViewVisible: !document.getElementById('sharing-view').hidden,
            hasVideoWidth: document.getElementById('preview').videoWidth > 0,
            audioTrackCount: window.__activeShare.stream.getAudioTracks().length,
            videoTrackCount: window.__activeShare.stream.getVideoTracks().length,
            statusText: document.getElementById('sharing-status').textContent,
          })
        `);
        await win.webContents.executeJavaScript(`window.stopShare()`);

        console.log('TEST_DONE', JSON.stringify({ normalResult, backToPicker, fallbackResult }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-e2e <goodPid> <roomSlug> <holdMs>
  // [password] [switchMarkerPath]` joins a real room as host, starts
  // sharing, then stays alive so an external browser-based viewer can join
  // the same room concurrently (task 6.2's cross-process interop check, plus
  // viewer-count and switch-source verification when switchMarkerPath is
  // given).
  const verifyE2eIndex = args.indexOf('--verify-e2e');
  if (verifyE2eIndex !== -1) {
    const goodPid = Number(args[verifyE2eIndex + 1]);
    const slug = args[verifyE2eIndex + 2];
    const holdMs = Number(args[verifyE2eIndex + 3] ?? 15000);

    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const password = args[verifyE2eIndex + 4];
        await win.webContents.executeJavaScript(
          `window.__vsblRtc.joinRoom(${JSON.stringify(slug)}, ${password ? JSON.stringify(password) : 'undefined'})`
        );
        await new Promise((resolve) => setTimeout(resolve, 500));

        const sourceIds = await win.webContents.executeJavaScript(
          `Array.from(document.querySelectorAll('.source-card')).map(el => el.dataset.sourceId)`
        );
        await win.webContents.executeJavaScript(
          `window.startShare({ sourceId: ${JSON.stringify(sourceIds[0])}, excludePid: ${goodPid} })`
        );
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const linkText = await win.webContents.executeJavaScript(
          `document.querySelector('.room-link-text').textContent`
        );
        const initialViewerCount = await win.webContents.executeJavaScript(
          `document.getElementById('viewer-count').textContent`
        );

        console.log('E2E_READY', JSON.stringify({ linkText, initialViewerCount }));

        // The harness-launching script signals us via this marker once an
        // external viewer has joined, so we test switch-source against a
        // real peer connection instead of racing an arbitrary sleep.
        const switchMarkerPath = args[verifyE2eIndex + 5];
        let afterViewerJoinedCount = null;
        let switchResult = null;
        if (switchMarkerPath) {
          const start = Date.now();
          while (!fs.existsSync(switchMarkerPath) && Date.now() - start < 30000) {
            await new Promise((r) => setTimeout(r, 200));
          }
          afterViewerJoinedCount = await win.webContents.executeJavaScript(
            `document.getElementById('viewer-count').textContent`
          );

          // Switch to a different source (index 1, if one exists) without
          // dropping the share.
          if (sourceIds.length > 1) {
            await win.webContents.executeJavaScript(`document.querySelector('.switch-source-btn').click()`);
            await new Promise((resolve) => setTimeout(resolve, 300));
            await win.webContents.executeJavaScript(
              `document.querySelector('.source-card[data-source-id="${sourceIds[1]}"]').click()`
            );
            await win.webContents.executeJavaScript(`document.getElementById('share-btn').click()`);
            await new Promise((resolve) => setTimeout(resolve, 1500));
            switchResult = await win.webContents.executeJavaScript(`
              ({
                sharingViewVisible: !document.getElementById('sharing-view').hidden,
                videoTrackCount: window.__activeShare.stream.getVideoTracks().length,
                statusText: document.getElementById('status').textContent,
              })
            `);
          }
        }

        await new Promise((resolve) => setTimeout(resolve, holdMs));

        const finalState = await win.webContents.executeJavaScript(`
          ({
            audioTrackCount: window.__activeShare ? window.__activeShare.stream.getAudioTracks().length : null,
            videoTrackCount: window.__activeShare ? window.__activeShare.stream.getVideoTracks().length : null,
            viewerCountText: document.getElementById('viewer-count').textContent,
          })
        `);
        console.log(
          'TEST_DONE',
          JSON.stringify({ linkText, initialViewerCount, afterViewerJoinedCount, switchResult, finalState })
        );
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-unsupported-platform` closes the
  // loop between the 5.5 unit test (pure function, mocked strings) and the
  // real app: forces the *main-process* platform:check handler (above) to
  // report unsupported, then confirms startShare() genuinely refuses to
  // start -- no video capture attempted, sharing view never shown. (An
  // earlier version tried to override window.vsblDesktop.checkPlatformSupported
  // from the renderer side instead; contextBridge freezes exposed objects,
  // so that silently no-op'd -- forcing it at the main-process handler is the
  // correct injection point.)
  if (args.includes('--verify-unsupported-platform')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const firstSourceId = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card').dataset.sourceId`
        );

        const result = await win.webContents.executeJavaScript(`
          (async () => {
            let threw = null;
            try {
              await window.startShare({ sourceId: ${JSON.stringify(firstSourceId)}, excludePid: null });
            } catch (err) {
              threw = String(err && err.message || err);
            }
            return {
              threw,
              sharingViewVisible: !document.getElementById('sharing-view').hidden,
              activeShareIsNull: window.__activeShare == null,
            };
          })()
        `);

        console.log('TEST_DONE', JSON.stringify(result));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-source-refresh` confirms the
  // picker's periodic re-fetch picks up a window opened after the app
  // started, without needing a restart.
  if (args.includes('--verify-source-refresh')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const beforeCount = await win.webContents.executeJavaScript(
          `document.querySelectorAll('.source-card').length`
        );

        console.log('SOURCE_REFRESH_READY', beforeCount);
        // The harness-launching script opens a new window and signals us by
        // writing this marker; poll for it instead of a fixed sleep so the
        // test isn't racing an arbitrary external delay.
        const markerPath = args[args.indexOf('--verify-source-refresh') + 1];
        const start = Date.now();
        while (!fs.existsSync(markerPath) && Date.now() - start < 60000) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (!fs.existsSync(markerPath)) {
          throw new Error('marker file never appeared -- new window was not opened in time');
        }

        // Wait past at least one refresh cycle (2s) after the marker.
        await new Promise((r) => setTimeout(r, 2500));

        const afterCount = await win.webContents.executeJavaScript(
          `document.querySelectorAll('.source-card').length`
        );
        const afterNames = await win.webContents.executeJavaScript(`
          Array.from(document.querySelectorAll('.source-card span')).map(s => s.textContent)
        `);

        console.log('TEST_DONE', JSON.stringify({ beforeCount, afterCount, afterNames }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
    return;
  }

  // Harness mode: `electron . -- --verify-room-password` drives the real
  // "Create room" UI (password + quality/fps) and confirms the resulting
  // getUserMedia call requested the selected preset's exact constraints.
  if (args.includes('--verify-room-password')) {
    win.webContents.once('did-finish-load', async () => {
      try {
        await win.webContents.executeJavaScript(`
          (async () => {
            const start = Date.now();
            while (!window.__picker && Date.now() - start < 5000) {
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!window.__picker) throw new Error('picker did not initialize within 5s');
          })()
        `);

        const initial = await win.webContents.executeJavaScript(`
          ({
            roomSetupVisible: !document.getElementById('room-setup-row').hidden,
            roomLinkRowVisible: !document.getElementById('room-link-row').hidden,
            qualityOptionCount: document.getElementById('quality-select').options.length,
            fpsOptionCount: document.getElementById('fps-select').options.length,
          })
        `);

        await win.webContents.executeJavaScript(`
          (() => {
            document.getElementById('room-password').value = 'hunter2';
            document.getElementById('create-room-btn').click();
          })()
        `);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const afterCreate = await win.webContents.executeJavaScript(`
          ({
            roomSetupVisible: !document.getElementById('room-setup-row').hidden,
            roomLinkRowVisible: !document.getElementById('room-link-row').hidden,
            linkText: document.querySelector('.room-link-text').textContent,
            copyBtnDisabled: document.querySelector('.copy-link-btn').disabled,
          })
        `);

        clipboard.writeText(''); // clear, so a false-positive from an earlier run can't leak in
        await win.webContents.executeJavaScript(`document.querySelector('.copy-link-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        // Read via Electron's own clipboard module (main process), not
        // navigator.clipboard from the renderer -- the latter has the same
        // "document not focused" failure mode on read as it does on write.
        console.log('CLIPBOARD_CHECK', JSON.stringify({ text: clipboard.readText() }));

        const firstSourceId = await win.webContents.executeJavaScript(
          `document.querySelector('.source-card').dataset.sourceId`
        );

        await win.webContents.executeJavaScript(`
          (() => {
            window.__gdmCalls = [];
            const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
            navigator.mediaDevices.getUserMedia = (constraints) => {
              window.__gdmCalls.push(constraints);
              return orig(constraints);
            };
            document.getElementById('quality-select').value = '720p';
            document.getElementById('fps-select').value = '45';
          })()
        `);

        await win.webContents.executeJavaScript(`document.querySelector('.source-card').click()`);
        await win.webContents.executeJavaScript(`document.getElementById('share-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 1500));

        const gumCalls = await win.webContents.executeJavaScript(`JSON.stringify(window.__gdmCalls)`);

        // Copy button must also work from the sharing view (not just the picker).
        const sharingCopyBtnExists = await win.webContents.executeJavaScript(
          `!document.getElementById('sharing-view').hidden && !!document.querySelector('#sharing-view .copy-link-btn')`
        );
        clipboard.writeText('');
        await win.webContents.executeJavaScript(`document.querySelector('#sharing-view .copy-link-btn').click()`);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const sharingClipboard = clipboard.readText();

        console.log('TEST_DONE', JSON.stringify({ initial, afterCreate, gumCalls, sharingCopyBtnExists, sharingClipboard }));
        app.quit();
      } catch (err) {
        console.error('TEST_ERROR', String((err && err.stack) || err));
        app.exit(1);
      }
    });
  }
});

app.on('window-all-closed', () => app.quit());
