const { app, BrowserWindow, ipcMain, desktopCapturer, Menu, clipboard, screen, dialog, globalShortcut } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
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
  process.argv.includes('--verify-bridge');
if (isHarnessMode) {
  // Avoid clashing with any other Electron instance's default profile dir
  // (and the disk-cache permission errors that caused) when run repeatedly.
  app.setPath('userData', path.join(os.tmpdir(), 'vsbl-desktop-test-' + Date.now()));
}

// Registers this app as the OS handler for vsbl:// links (Windows registry
// entry). process.defaultApp is true when running unpackaged via
// `electron .` -- Electron's own recommended pattern for that case is to
// pass the real launch command explicitly, since the "app" the OS would
// otherwise register is the generic electron.exe wrapper, not this project.
// Skipped in harness mode so repeated automated test runs don't keep
// rewriting the real Windows registry entry.
if (!isHarnessMode) {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('vsbl', process.execPath, [path.resolve(process.argv[1])]);
    }
  } else {
    app.setAsDefaultProtocolClient('vsbl');
  }
}

// Only one running instance handles vsbl:// links -- a second launch (e.g.
// clicking another room link while the app is already open) hands its
// argv to the first instance via 'second-instance' instead of opening a
// redundant window.
const gotSingleInstanceLock = isHarnessMode || app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let pendingDeepLinkSlug = null;

function parseDeepLinkSlug(arg) {
  const match = typeof arg === 'string' && arg.match(/^vsbl:\/\/room\/([a-z0-9-]{6,64})\/?$/);
  return match ? match[1] : null;
}

function handleDeepLinkArgv(argv, win) {
  const slug = argv.map(parseDeepLinkSlug).find((s) => s !== null);
  if (!slug || !win) return;
  if (win.webContents.isLoadingMainFrame()) {
    pendingDeepLinkSlug = slug;
  } else {
    win.webContents.send('deep-link:room', slug);
  }
}

app.on('second-instance', (_event, argv) => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
  handleDeepLinkArgv(argv, win);
});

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

const STOP_HOTKEY = 'Control+Alt+Shift+P';
let currentPhase = 'idle';

ipcMain.on('share:phase-changed', (event, phase) => {
  currentPhase = phase;
  const isSharing = phase === 'sharing' || phase === 'switching';
  if (isSharing && !globalShortcut.isRegistered(STOP_HOTKEY)) {
    globalShortcut.register(STOP_HOTKEY, () => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win) win.webContents.send('hotkey:stop');
    });
  } else if (!isSharing && globalShortcut.isRegistered(STOP_HOTKEY)) {
    globalShortcut.unregister(STOP_HOTKEY);
  }
});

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

ipcMain.handle('window:set-always-on-top', (event, value) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.setAlwaysOnTop(!!value);
  return !!value;
});

function createWindow() {
  // Removes the default File/Edit/View/Window/Help menu bar -- this app has
  // no use for it (no text editing, no window-menu commands) and it just
  // adds visual clutter above the picker/sharing UI.
  Menu.setApplicationMenu(null);

  const prefs = readPrefsSync();

  const win = new BrowserWindow({
    width: 1000,
    height: 640,
    minWidth: 860,
    minHeight: 560,
    show: !isHarnessMode,
    alwaysOnTop: prefs.alwaysOnTop === true,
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

  // Spec 2 §6.2: a close during an active share (or mid-switch, since the
  // old source is still live until the switch completes) would otherwise
  // silently cut off every viewer with no warning.
  win.on('close', (event) => {
    if (currentPhase !== 'sharing' && currentPhase !== 'switching') return;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['Cancelar', 'Fechar mesmo assim'],
      defaultId: 0,
      cancelId: 0,
      message: 'Um compartilhamento está ativo',
      detail: 'Fechar a janela agora encerra a transmissão para quem estiver assistindo.',
    });
    if (choice !== 1) event.preventDefault();
  });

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

const SESSION_FILE = path.join(app.getPath('userData'), 'session.json');
const PREFS_FILE = path.join(app.getPath('userData'), 'prefs.json');

ipcMain.handle('session:get-token', () => {
  try {
    const { token } = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8'));
    if (typeof token === 'string' && token) return token;
  } catch {
    // File doesn't exist yet, or is corrupted -- generate a fresh one.
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(SESSION_FILE, JSON.stringify({ token }));
  return token;
});

function readPrefsSync() {
  try {
    return JSON.parse(fs.readFileSync(PREFS_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

ipcMain.handle('prefs:get', () => readPrefsSync());

ipcMain.handle('prefs:set', (_event, patch) => {
  const next = { ...readPrefsSync(), ...patch };
  fs.writeFileSync(PREFS_FILE, JSON.stringify(next));
  return next;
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
ipcMain.on('update:install', () => {
  autoUpdater.quitAndInstall();
});

app.whenReady().then(() => {
  const win = createWindow();

  pendingDeepLinkSlug = process.argv.map(parseDeepLinkSlug).find((s) => s !== null) ?? null;
  win.webContents.once('did-finish-load', () => {
    if (pendingDeepLinkSlug) {
      win.webContents.send('deep-link:room', pendingDeepLinkSlug);
      pendingDeepLinkSlug = null;
    }
  });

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
  // interrupt one. checkForUpdates() (not ...AndNotify) since the renderer
  // shows its own small "update ready" icon once downloaded instead of
  // relying on the OS-native notification.
  if (!isHarnessMode && app.isPackaged) {
    autoUpdater.on('error', (err) => {
      console.error('[update] error', (err && err.message) || err);
    });
    autoUpdater.on('update-downloaded', () => {
      win.webContents.send('update:ready');
    });
    setTimeout(() => {
      autoUpdater.checkForUpdates().catch((err) => {
        console.error('[update] checkForUpdates failed', (err && err.message) || err);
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

});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => globalShortcut.unregisterAll());
