// Task 1.2 spike harness: bridges native PCM audio events into a
// MediaStreamTrackGenerator, records the resulting MediaStreamTrack with
// MediaRecorder, and saves the recording to disk for comparison against the
// addon's raw WAV dump (see desktop/native/spike/).
const SAMPLE_RATE = 48000;
const CHANNELS = 2;

console.log('renderer script loaded');
window.addEventListener('error', (e) => {
  console.error('window error:', e.message, e.filename, e.lineno);
  window.vsblDesktop.reportTestError(`window error: ${e.message}`);
});
window.addEventListener('unhandledrejection', (e) => {
  console.error('unhandled rejection:', e.reason);
  window.vsblDesktop.reportTestError(`unhandled rejection: ${e.reason}`);
});

// Password is only settable at room creation (not changeable after), so
// creation waits for an explicit "Create room" click instead of happening
// automatically on startup.
document.getElementById('create-room-btn')?.addEventListener('click', () => {
  const password = document.getElementById('room-password').value || undefined;
  document.getElementById('room-setup-row').hidden = true;
  document.getElementById('room-link-row').hidden = false;
  window.__vsblRtc?.createRoom(password);
});

window.__vsblRtc?.onRoomReady(({ url }) => {
  document.querySelectorAll('.room-link-text').forEach((el) => {
    el.textContent = url;
  });
  // Both the picker's and the sharing view's copy button, so the link (with
  // the password embedded, if any) stays copyable while already sharing too.
  document.querySelectorAll('.copy-link-btn').forEach((copyBtn) => {
    copyBtn.disabled = false;
    copyBtn.addEventListener('click', () => {
      // Electron's native clipboard module, not navigator.clipboard: the web
      // Clipboard API throws "Document is not focused" whenever the window
      // doesn't hold OS focus at the exact click moment -- a real, silent
      // failure mode for a desktop app (this had no .catch(), so it used to
      // fail with zero feedback to the user).
      window.vsblDesktop.copyToClipboard(url);
      copyBtn.textContent = 'Copiado!';
      setTimeout(() => {
        copyBtn.textContent = 'Copiar';
      }, 1500);
    });
  });
});

window.__vsblRtc?.onViewerCountChange((count) => {
  const el = document.getElementById('viewer-count');
  if (!el) return;
  el.textContent = count === 1 ? '1 espectador' : `${count} espectadores`;
});

// Tasks 3.2/3.3: confirm every bridged API resolves with real data (no
// undefined/ReferenceError) and that contextIsolation genuinely blocks
// direct require/process access from this renderer.
window.vsblDesktop.onVerifyRun(async () => {
  try {
    const results = {};

    results.hasRequire = typeof require !== 'undefined';
    results.hasProcess = typeof process !== 'undefined';

    const sources = await window.vsblDesktop.listSources();
    results.sourcesIsArray = Array.isArray(sources);
    results.sourcesCount = Array.isArray(sources) ? sources.length : null;
    results.sourcesSample = Array.isArray(sources) && sources.length ? sources[0].name : null;

    const commsApps = await window.vsblDesktop.listCommsApps();
    results.commsAppsIsArray = Array.isArray(commsApps);
    results.commsApps = commsApps;

    results.hasStartAudioCapture = typeof window.vsblDesktop.startAudioCapture === 'function';
    results.hasStopAudioCapture = typeof window.vsblDesktop.stopAudioCapture === 'function';

    window.vsblDesktop.reportTestDone(results);
  } catch (err) {
    window.vsblDesktop.reportTestError(String((err && err.stack) || err));
  }
});

// Section 4: screen/window source picker. This is the real app UI -- source
// selection and the comms-app exclusion control -- per
// specs/desktop/native-windows-host/spec.md "Screen or window source
// selection" and "Default exclusion target from running processes".
//
// Sources and comms apps are re-fetched on a short interval (not just once
// at startup) so a window opened after the app launched shows up in the
// picker without restarting it. Refreshing rebuilds the list but preserves
// the current selection when it's still present, and skips the (moderately
// expensive, thumbnail-generating) work entirely while a share is active.
const SOURCES_REFRESH_MS = 2000;

function initQualityFpsSelects() {
  const qualitySelect = document.getElementById('quality-select');
  const fpsSelect = document.getElementById('fps-select');
  const warningEl = document.getElementById('quality-warning');
  const quality = window.__vsblQuality;
  if (!quality || !qualitySelect || !fpsSelect) {
    return;
  }

  qualitySelect.innerHTML = '';
  for (const preset of quality.QUALITY_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.label;
    if (preset.id === quality.DEFAULT_QUALITY_ID) opt.selected = true;
    qualitySelect.appendChild(opt);
  }

  fpsSelect.innerHTML = '';
  for (const fps of quality.FPS_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(fps);
    opt.textContent = `${fps} fps`;
    if (fps === quality.DEFAULT_FPS) opt.selected = true;
    fpsSelect.appendChild(opt);
  }

  const updateWarning = () => {
    const preset = quality.findQualityPreset(qualitySelect.value);
    warningEl.hidden = !preset.warning;
    warningEl.textContent = preset.warning || '';
  };
  qualitySelect.addEventListener('change', updateWarning);
  updateWarning();
}

async function initPicker() {
  const sourcesEl = document.getElementById('sources');
  const excludeSelect = document.getElementById('exclude-select');
  const shareBtn = document.getElementById('share-btn');
  const cancelBtn = document.getElementById('cancel-btn');
  const statusEl = document.getElementById('status');

  initQualityFpsSelects();

  let selectedSourceId = null;

  function renderSources(sources) {
    const stillPresent = sources.some((s) => s.id === selectedSourceId);
    if (!stillPresent) {
      selectedSourceId = null;
    }

    sourcesEl.innerHTML = '';
    for (const source of sources) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'source-card' + (source.id === selectedSourceId ? ' selected' : '');
      card.dataset.sourceId = source.id;
      const img = document.createElement('img');
      img.src = source.thumbnailDataUrl || '';
      img.alt = '';
      const label = document.createElement('span');
      label.textContent = source.name;
      card.append(img, label);
      card.addEventListener('click', () => {
        sourcesEl.querySelectorAll('.source-card.selected').forEach((el) => el.classList.remove('selected'));
        card.classList.add('selected');
        selectedSourceId = source.id;
        shareBtn.disabled = false;
      });
      sourcesEl.appendChild(card);
    }
    shareBtn.disabled = !selectedSourceId;
  }

  function renderCommsApps(commsApps) {
    const previousPid = excludeSelect.value;
    const stillPresent = commsApps.some((a) => String(a.pid) === previousPid);

    // listCommsApps() already orders Discord first when running (design.md
    // decision 5); a plain <select> defaults to its first <option>, which is
    // exactly the spec's "Running Discord is pre-selected for exclusion"
    // scenario -- no extra pre-selection logic needed here.
    excludeSelect.innerHTML = '';
    if (commsApps.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Nenhum detectado';
      excludeSelect.appendChild(opt);
    } else {
      for (const app of commsApps) {
        const opt = document.createElement('option');
        opt.value = String(app.pid);
        opt.textContent = app.exeName;
        excludeSelect.appendChild(opt);
      }
    }
    if (stillPresent) {
      excludeSelect.value = previousPid;
    }
  }

  async function refresh() {
    if (document.getElementById('picker-view').hidden) {
      return; // actively sharing -- nothing to refresh right now
    }
    const [sources, commsApps] = await Promise.all([
      window.vsblDesktop.listSources(),
      window.vsblDesktop.listCommsApps(),
    ]);
    renderSources(sources);
    renderCommsApps(commsApps);
  }

  await refresh();
  setInterval(() => {
    refresh().catch((err) => console.error('picker refresh failed:', err));
  }, SOURCES_REFRESH_MS);

  cancelBtn.addEventListener('click', () => {
    selectedSourceId = null;
    sourcesEl.querySelectorAll('.source-card.selected').forEach((el) => el.classList.remove('selected'));
    shareBtn.disabled = true;
    statusEl.textContent = '';
    if (isSwitchingSource) {
      isSwitchingSource = false;
      document.getElementById('picker-view').hidden = true;
      document.getElementById('sharing-view').hidden = false;
      return;
    }
    window.vsblDesktop.reportPickerCancelled();
  });

  shareBtn.addEventListener('click', () => {
    if (!selectedSourceId) {
      return;
    }
    const excludePid = excludeSelect.value ? Number(excludeSelect.value) : null;
    const qualityId = document.getElementById('quality-select')?.value;
    const fps = Number(document.getElementById('fps-select')?.value) || undefined;

    if (isSwitchingSource) {
      statusEl.textContent = 'Trocando fonte...';
      performSwitchSource({ sourceId: selectedSourceId, qualityId, fps })
        .then(() => {
          statusEl.textContent = '';
        })
        .catch((err) => {
          statusEl.textContent = `Falha ao trocar de fonte: ${err.message}`;
        });
      return;
    }

    statusEl.textContent = 'Iniciando compartilhamento...';
    window.vsblDesktop.reportPickerConfirmed({ sourceId: selectedSourceId, excludePid, qualityId, fps });
    startShare({ sourceId: selectedSourceId, excludePid, qualityId, fps }).catch((err) => {
      statusEl.textContent = `Falha ao iniciar o compartilhamento: ${err.message}`;
      window.vsblDesktop.reportShareFailed(String((err && err.stack) || err));
    });
  });

  // Exposed for the --verify-picker harness (drives real DOM clicks via
  // executeJavaScript) and for section 5 to read current selection state.
  window.__picker = {
    getSelectedSourceId: () => selectedSourceId,
    getSelectedExcludePid: () => (excludeSelect.value ? Number(excludeSelect.value) : null),
  };
}

if (document.getElementById('sources')) {
  initPicker().catch((err) => {
    console.error('picker init failed:', err);
    window.vsblDesktop.reportTestError(`picker init failed: ${String((err && err.stack) || err)}`);
  });
}

// Section 5: capture pipeline. On share confirm: check the platform is
// supported (5.5), capture video via desktopCapturer's chosen source (5.1),
// pipe native process-loopback-exclude PCM into a MediaStreamTrackGenerator
// (5.2, same mechanism proven in the section-1.2 spike), and fall back to
// video-only if audio capture fails rather than aborting the whole share
// (5.4). Microphone is never touched anywhere in this path (5.3) -- video
// comes from desktopCapturer, audio comes only from the native WASAPI
// loopback bridge, and no `getUserMedia({audio: true})` call exists in this
// file or anywhere else in desktop/.
let activeShare = null;
let isSwitchingSource = false;

// chromeMediaSource desktop capture uses the legacy "mandatory" constraint
// style, including for resolution/frame rate -- min===max pins the exact
// value rather than treating it as a mere hint (unlike the modern bare
// {width, height, frameRate} constraint syntax web/src/host.ts uses for
// getDisplayMedia). Shared by startShare() and performSwitchSource() so a
// source switch mid-share requests the same quality/fps semantics.
function buildDesktopVideoMandatory(sourceId, qualityId, fps) {
  const mandatory = { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId };
  const preset = window.__vsblQuality?.findQualityPreset(qualityId);
  if (preset) {
    mandatory.minWidth = preset.width;
    mandatory.maxWidth = preset.width;
    mandatory.minHeight = preset.height;
    mandatory.maxHeight = preset.height;
  }
  if (fps) {
    mandatory.maxFrameRate = fps;
  }
  return mandatory;
}

// Re-opens the picker to choose a new source without dropping the room,
// viewers, or the native audio session -- only the video track is swapped
// (PeerHub.replaceVideoTrack does it without renegotiating).
async function performSwitchSource({ sourceId, qualityId, fps }) {
  const mandatory = buildDesktopVideoMandatory(sourceId, qualityId, fps);
  const newVideoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } });
  const newTrack = newVideoStream.getVideoTracks()[0];

  // Capture the outgoing track *before* replaceVideoTrack runs --
  // window.__vsblRtc.replaceVideoTrack() already removes it from
  // activeShare.stream and adds newTrack in its place (same MediaStream
  // instance), so re-reading getVideoTracks()[0] afterward would return
  // newTrack itself, not the old one. That mislabeling used to make this
  // function immediately .stop() the track it had just switched to.
  const oldTrack = activeShare.stream.getVideoTracks()[0];
  await window.__vsblRtc?.replaceVideoTrack(newTrack);
  if (oldTrack) oldTrack.stop();

  isSwitchingSource = false;
  document.getElementById('picker-view').hidden = true;
  document.getElementById('sharing-view').hidden = false;
  // The <video> element already has activeShare.stream as its srcObject and
  // that same MediaStream instance was just mutated in place, so it picks up
  // the new track automatically -- no need to reassign srcObject.
}

document.querySelector('#sharing-view .switch-source-btn')?.addEventListener('click', () => {
  isSwitchingSource = true;
  document.getElementById('sharing-view').hidden = true;
  document.getElementById('picker-view').hidden = false;
});

function startNativeAudioTrack(pid) {
  return new Promise((resolve, reject) => {
    if (typeof MediaStreamTrackGenerator === 'undefined') {
      reject(new Error('MediaStreamTrackGenerator is not available in this Electron/Chromium build'));
      return;
    }

    const generator = new MediaStreamTrackGenerator({ kind: 'audio' });
    const writer = generator.writable.getWriter();
    let timestampUs = 0;
    let settled = false;

    const unsubscribe = window.vsblDesktop.onAudioEvent((samples, frameCountOrError) => {
      if (samples === null) {
        if (!settled) {
          settled = true;
          unsubscribe();
          reject(new Error(String(frameCountOrError)));
        }
        return;
      }
      if (!settled) {
        settled = true;
        resolve({ track: generator, stop: () => { unsubscribe(); window.vsblDesktop.stopAudioCapture(); } });
      }
      try {
        const audioData = new AudioData({
          format: 'f32',
          sampleRate: SAMPLE_RATE,
          numberOfFrames: frameCountOrError,
          numberOfChannels: CHANNELS,
          timestamp: timestampUs,
          data: samples,
        });
        timestampUs += Math.round((frameCountOrError / SAMPLE_RATE) * 1e6);
        writer.write(audioData);
      } catch (err) {
        console.error('AudioData write failed during share:', err);
      }
    });

    window.vsblDesktop.startAudioCapture(pid, true);

    setTimeout(() => {
      if (!settled) {
        settled = true;
        unsubscribe();
        reject(new Error('audio capture did not start within 5s'));
      }
    }, 5000);
  });
}

async function startShare({ sourceId, excludePid, qualityId, fps }) {
  const platform = await window.vsblDesktop.checkPlatformSupported();
  if (!platform.supported) {
    throw new Error(platform.reason);
  }

  const mandatory = buildDesktopVideoMandatory(sourceId, qualityId, fps);
  const videoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } });
  const videoTrack = videoStream.getVideoTracks()[0];
  const combinedStream = new MediaStream([videoTrack]);

  document.getElementById('picker-view').hidden = true;
  document.getElementById('sharing-view').hidden = false;
  const previewEl = document.getElementById('preview');
  const sharingStatusEl = document.getElementById('sharing-status');
  previewEl.srcObject = combinedStream;

  let audioSession = null;
  if (excludePid !== null) {
    try {
      audioSession = await startNativeAudioTrack(excludePid);
      combinedStream.addTrack(audioSession.track);
      previewEl.srcObject = combinedStream;
      sharingStatusEl.textContent = 'Compartilhando vídeo + áudio do sistema (app selecionado excluído).';
    } catch (err) {
      console.error('audio capture failed, continuing video-only:', err);
      sharingStatusEl.textContent = 'Compartilhando somente vídeo -- o áudio do sistema não está incluído.';
    }
  } else {
    sharingStatusEl.textContent = 'Compartilhando somente vídeo -- nenhum app de comunicação selecionado para excluir.';
  }

  activeShare = {
    stream: combinedStream,
    stopAudio: audioSession ? audioSession.stop : null,
  };
  window.__activeShare = activeShare;
  window.vsblDesktop.reportShareStarted({ hasAudio: !!audioSession });

  // Section 6: hand the combined stream to the existing PeerHub exactly as
  // web/src/main.ts's host flow does -- offered on room-joined for peers
  // already in the room, and on peer-joined for anyone who joins after.
  window.__vsblRtc?.offerStreamToAllPeers(combinedStream);
}

function stopShare() {
  if (!activeShare) {
    return;
  }
  // Must run before the tracks are stopped below: this is what actually
  // makes each viewer's RTCPeerConnection go "disconnected"/"closed" and
  // their tile disappear -- ending the local track alone never touches any
  // connectionState (see stopSharing()'s doc comment in signaling-entry.ts).
  window.__vsblRtc?.stopSharing();
  activeShare.stream.getTracks().forEach((track) => track.stop());
  if (activeShare.stopAudio) {
    activeShare.stopAudio();
  }
  activeShare = null;
  window.__activeShare = null;

  document.getElementById('sharing-view').hidden = true;
  document.getElementById('picker-view').hidden = false;
  document.getElementById('preview').srcObject = null;
}

document.getElementById('stop-share-btn')?.addEventListener('click', stopShare);

window.vsblDesktop.onTestRun(async ({ pid, exclude, durationMs, outPath }) => {
  console.log('test:run received', pid, exclude, durationMs, outPath);
  try {
    if (typeof MediaStreamTrackGenerator === 'undefined') {
      throw new Error('MediaStreamTrackGenerator is not available in this Electron/Chromium build');
    }

    const generator = new MediaStreamTrackGenerator({ kind: 'audio' });
    const writer = generator.writable.getWriter();
    let timestampUs = 0;
    let framesReceived = 0;
    let writeErrors = 0;

    window.vsblDesktop.onAudioEvent((samples, frameCountOrError) => {
      if (samples === null) {
        console.error('native capture error:', frameCountOrError);
        return;
      }
      const frameCount = frameCountOrError;
      framesReceived += frameCount;
      try {
        const audioData = new AudioData({
          format: 'f32',
          sampleRate: SAMPLE_RATE,
          numberOfFrames: frameCount,
          numberOfChannels: CHANNELS,
          timestamp: timestampUs,
          data: samples,
        });
        timestampUs += Math.round((frameCount / SAMPLE_RATE) * 1e6);
        writer.write(audioData);
      } catch (err) {
        writeErrors += 1;
        console.error('AudioData/writer.write failed:', err);
      }
    });

    const stream = new MediaStream([generator]);
    const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus' });
    const chunks = [];
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    const recordingStopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });

    window.vsblDesktop.startAudioCapture(pid, exclude);
    recorder.start();

    await new Promise((resolve) => setTimeout(resolve, durationMs));

    recorder.stop();
    window.vsblDesktop.stopAudioCapture();
    await recordingStopped;

    const blob = new Blob(chunks, { type: 'audio/webm' });
    const buf = await blob.arrayBuffer();
    await window.vsblDesktop.saveFile(outPath, buf);

    window.vsblDesktop.reportTestDone({ framesReceived, writeErrors, bytesRecorded: buf.byteLength });
  } catch (err) {
    window.vsblDesktop.reportTestError(String((err && err.stack) || err));
  }
});

// Task 1.3: measure main->renderer IPC latency (Date.now() at send vs.
// receipt -- a shared OS wall clock, valid across the process boundary) and
// inter-arrival gaps over a real continuous capture, to catch buffering or
// dropout before building the rest of the app on this pipeline.
window.vsblDesktop.onLatencyRun(async ({ pid, exclude, durationMs }) => {
  try {
    const latencies = [];
    const arrivalTimes = [];
    let totalFrames = 0;
    let eventCount = 0;
    let errorCount = 0;
    const errors = [];

    window.vsblDesktop.onAudioEvent((samples, frameCountOrError, sentAtMs) => {
      const now = Date.now();
      if (samples === null) {
        errorCount += 1;
        errors.push(String(frameCountOrError));
        return;
      }
      eventCount += 1;
      totalFrames += frameCountOrError;
      latencies.push(now - sentAtMs);
      arrivalTimes.push(now);
    });

    window.vsblDesktop.startAudioCapture(pid, exclude);
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    window.vsblDesktop.stopAudioCapture();
    await new Promise((resolve) => setTimeout(resolve, 300)); // flush trailing events

    const gaps = [];
    for (let i = 1; i < arrivalTimes.length; i += 1) {
      gaps.push(arrivalTimes[i] - arrivalTimes[i - 1]);
    }

    const sortedLatencies = [...latencies].sort((a, b) => a - b);
    const sortedGaps = [...gaps].sort((a, b) => a - b);
    const percentile = (sorted, p) =>
      sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : null;

    const expectedFrames = Math.round((durationMs / 1000) * 48000);

    window.vsblDesktop.reportTestDone({
      eventCount,
      errorCount,
      errors: errors.slice(0, 5),
      totalFrames,
      expectedFrames,
      frameDeficit: expectedFrames - totalFrames,
      latencyMs: {
        min: sortedLatencies[0] ?? null,
        p50: percentile(sortedLatencies, 0.5),
        p95: percentile(sortedLatencies, 0.95),
        max: sortedLatencies[sortedLatencies.length - 1] ?? null,
      },
      gapMs: {
        min: sortedGaps[0] ?? null,
        p50: percentile(sortedGaps, 0.5),
        p95: percentile(sortedGaps, 0.95),
        max: sortedGaps[sortedGaps.length - 1] ?? null,
      },
    });
  } catch (err) {
    window.vsblDesktop.reportTestError(String((err && err.stack) || err));
  }
});
