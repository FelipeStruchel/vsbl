const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('vsblDesktop', {
  listSources: () => ipcRenderer.invoke('sources:list'),
  listCommsApps: () => ipcRenderer.invoke('commsapps:list'),
  checkPlatformSupported: () => ipcRenderer.invoke('platform:check'),

  getSessionToken: () => ipcRenderer.invoke('session:get-token'),
  getPrefs: () => ipcRenderer.invoke('prefs:get'),
  setPrefs: (patch) => ipcRenderer.invoke('prefs:set', patch),
  notifyPhaseChanged: (phase) => ipcRenderer.send('share:phase-changed', phase),
  onStopHotkey: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('hotkey:stop', listener);
    return () => ipcRenderer.removeListener('hotkey:stop', listener);
  },
  onDeepLinkRoom: (cb) => {
    const listener = (_event, slug) => cb(slug);
    ipcRenderer.on('deep-link:room', listener);
    return () => ipcRenderer.removeListener('deep-link:room', listener);
  },
  onUpdateReady: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('update:ready', listener);
    return () => ipcRenderer.removeListener('update:ready', listener);
  },
  installUpdate: () => ipcRenderer.send('update:install'),
  setAlwaysOnTop: (value) => ipcRenderer.invoke('window:set-always-on-top', value),

  setWindowMode: (mode) => ipcRenderer.invoke('window:set-mode', mode),
  onVisibilityChange: (cb) => {
    const listener = (_event, visible) => cb(visible);
    ipcRenderer.on('window:visibility', listener);
    return () => ipcRenderer.removeListener('window:visibility', listener);
  },

  startAudioCapture: (pid, exclude) => ipcRenderer.send('audio:start', pid, exclude),
  stopAudioCapture: () => ipcRenderer.send('audio:stop'),
  // Returns an unsubscribe function -- callers that start/stop capture more
  // than once per renderer lifetime (the real share flow, unlike the
  // one-shot section-1 spikes) must not accumulate listeners.
  onAudioEvent: (cb) => {
    const listener = (_event, samples, frameCountOrError, sentAtMs) =>
      cb(samples, frameCountOrError, sentAtMs);
    ipcRenderer.on('audio:event', listener);
    return () => ipcRenderer.removeListener('audio:event', listener);
  },

  onTestRun: (cb) => {
    ipcRenderer.on('test:run', (_event, params) => cb(params));
  },
  onLatencyRun: (cb) => {
    ipcRenderer.on('latency:run', (_event, params) => cb(params));
  },
  onVerifyRun: (cb) => {
    ipcRenderer.on('verify:run', () => cb());
  },
  saveFile: (path, arrayBuffer) => ipcRenderer.invoke('save:file', path, arrayBuffer),
  reportTestDone: (info) => ipcRenderer.send('test:done', info),
  reportTestError: (message) => ipcRenderer.send('test:error', message),

  reportPickerCancelled: () => ipcRenderer.send('picker:cancelled'),
  reportPickerConfirmed: (selection) => ipcRenderer.send('picker:confirmed', selection),
  reportShareStarted: (info) => ipcRenderer.send('share:started', info),
  reportShareFailed: (message) => ipcRenderer.send('share:failed', message),

  // Electron's native clipboard module (main-process only), not the web
  // Clipboard API -- navigator.clipboard.writeText() throws
  // "Document is not focused" whenever the window doesn't hold OS focus at
  // the exact click moment, which is a real, silent failure mode for a
  // desktop app (no .catch() means it fails with zero user-visible feedback).
  copyToClipboard: (text) => ipcRenderer.send('clipboard:write', text),
});
