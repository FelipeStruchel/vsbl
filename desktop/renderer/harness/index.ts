// desktop/renderer/harness/index.ts
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset } from "../../../web/src/quality.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";
import type { CaptureApi } from "../services/capture.js";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;

function setupAudioSpikeHarness(): void {
  // Section 1.2: drives a real native-audio capture through a
  // MediaStreamTrackGenerator and records it, for comparison against the
  // native addon's own raw WAV dump. Unchanged from the original
  // renderer.js -- this predates and is unrelated to the sharing UI.
  window.vsblDesktop.onTestRun(async ({ pid, exclude, durationMs, outPath }: any) => {
    try {
      if (typeof MediaStreamTrackGenerator === "undefined") {
        throw new Error("MediaStreamTrackGenerator is not available in this Electron/Chromium build");
      }
      const generator = new MediaStreamTrackGenerator({ kind: "audio" });
      const writer = generator.writable.getWriter();
      let timestampUs = 0;
      let framesReceived = 0;
      let writeErrors = 0;

      window.vsblDesktop.onAudioEvent((samples, frameCountOrError) => {
        if (samples === null) {
          console.error("native capture error:", frameCountOrError);
          return;
        }
        const frameCount = frameCountOrError as number;
        framesReceived += frameCount;
        try {
          const audioData = new AudioData({
            format: "f32",
            sampleRate: SAMPLE_RATE,
            numberOfFrames: frameCount,
            numberOfChannels: CHANNELS,
            timestamp: timestampUs,
            // TS 7's DOM lib pins BufferSource's ArrayBufferView to the
            // <ArrayBuffer> type argument, which a bare Float32Array (default
            // type argument <ArrayBufferLike>, covering SharedArrayBuffer
            // too) doesn't structurally satisfy -- same "legacy/experimental
            // API, cast past it" idiom used in services/capture.ts; no
            // behavior change, `samples` is still passed as-is.
            data: samples as unknown as BufferSource,
          });
          timestampUs += Math.round((frameCount / SAMPLE_RATE) * 1e6);
          writer.write(audioData);
        } catch (err) {
          writeErrors += 1;
          console.error("AudioData/writer.write failed:", err);
        }
      });

      const stream = new MediaStream([generator]);
      const recorder = new MediaRecorder(stream, { mimeType: "audio/webm;codecs=opus" });
      const chunks: Blob[] = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      const recordingStopped = new Promise<void>((resolve) => {
        recorder.onstop = () => resolve();
      });

      window.vsblDesktop.startAudioCapture(pid, exclude);
      recorder.start();
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      recorder.stop();
      window.vsblDesktop.stopAudioCapture();
      await recordingStopped;

      const blob = new Blob(chunks, { type: "audio/webm" });
      const buf = await blob.arrayBuffer();
      await window.vsblDesktop.saveFile(outPath, buf);

      window.vsblDesktop.reportTestDone({ framesReceived, writeErrors, bytesRecorded: buf.byteLength });
    } catch (err) {
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });

  // Section 1.3: measures main->renderer IPC latency and inter-arrival
  // gaps over a real continuous capture. Also unchanged from renderer.js.
  window.vsblDesktop.onLatencyRun(async ({ pid, exclude, durationMs }: any) => {
    try {
      const latencies: number[] = [];
      const arrivalTimes: number[] = [];
      let totalFrames = 0;
      let eventCount = 0;
      let errorCount = 0;
      const errors: string[] = [];

      window.vsblDesktop.onAudioEvent((samples, frameCountOrError, sentAtMs) => {
        const now = Date.now();
        if (samples === null) {
          errorCount += 1;
          errors.push(String(frameCountOrError));
          return;
        }
        eventCount += 1;
        totalFrames += frameCountOrError as number;
        latencies.push(now - sentAtMs);
        arrivalTimes.push(now);
      });

      window.vsblDesktop.startAudioCapture(pid, exclude);
      await new Promise((resolve) => setTimeout(resolve, durationMs));
      window.vsblDesktop.stopAudioCapture();
      await new Promise((resolve) => setTimeout(resolve, 300));

      const gaps: number[] = [];
      for (let i = 1; i < arrivalTimes.length; i++) gaps.push(arrivalTimes[i] - arrivalTimes[i - 1]);

      const sortedLatencies = [...latencies].sort((a, b) => a - b);
      const sortedGaps = [...gaps].sort((a, b) => a - b);
      const percentile = (sorted: number[], p: number): number | null =>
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
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });
}

function setupBridgeVerifyHarness(): void {
  // Section 3.2/3.3: confirms every bridged API resolves with real data and
  // that contextIsolation genuinely blocks direct require/process access.
  window.vsblDesktop.onVerifyRun(async () => {
    try {
      const results: Record<string, unknown> = {};
      results.hasRequire = typeof (window as any).require !== "undefined";
      results.hasProcess = typeof (window as any).process !== "undefined";

      const sources = await window.vsblDesktop.listSources();
      results.sourcesIsArray = Array.isArray(sources);
      results.sourcesCount = Array.isArray(sources) ? sources.length : null;
      results.sourcesSample = Array.isArray(sources) && sources.length ? sources[0].name : null;

      const commsApps = await window.vsblDesktop.listCommsApps();
      results.commsAppsIsArray = Array.isArray(commsApps);
      results.commsApps = commsApps;

      results.hasStartAudioCapture = typeof window.vsblDesktop.startAudioCapture === "function";
      results.hasStopAudioCapture = typeof window.vsblDesktop.stopAudioCapture === "function";

      window.vsblDesktop.reportTestDone(results);
    } catch (err) {
      window.vsblDesktop.reportTestError(String((err as Error)?.stack || err));
    }
  });
}

export function setupHarness(store: Store, session: SessionApi, capture: CaptureApi): void {
  setupAudioSpikeHarness();
  setupBridgeVerifyHarness();

  (window as any).__vsblRtc = {
    joinRoom: (slug: string, password?: string) => session.joinRoom(slug, password),
    offerStreamToAllPeers: (stream: MediaStream) => session.offerStreamToAllPeers(stream),
    replaceVideoTrack: (track: MediaStreamTrack) => session.replaceVideoTrack(track),
    stopSharing: () => session.stopSharing(),
    leaveRoom: () => session.leaveRoom(),
  };

  (window as any).__vsblQuality = {
    QUALITY_PRESETS,
    DEFAULT_QUALITY_ID,
    FPS_OPTIONS,
    DEFAULT_FPS,
    findQualityPreset,
  };

  Object.defineProperty(window, "__activeShare", {
    configurable: true,
    get() {
      const stream = capture.getActiveStream();
      return stream ? { stream } : null;
    },
  });

  // React state updates are asynchronous -- a harness clicking a button via
  // executeJavaScript and immediately reading the DOM can race the render.
  // Awaiting this resolves after the current macrotask queue drains, which
  // is enough for React's own scheduling (it flushes synchronously within
  // the same task for a plain DOM event handler, and this still covers the
  // rare case where it doesn't).
  (window as any).__vsblUi = {
    settled: () => new Promise<void>((resolve) => setTimeout(resolve, 0)),
  };

  void store; // reserved for future harness needs; not currently read directly
}
