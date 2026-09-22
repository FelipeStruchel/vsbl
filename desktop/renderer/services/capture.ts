// desktop/renderer/services/capture.ts
import { findQualityPreset } from "../../../web/src/quality.js";
import { computeLevel } from "../lib/audio-level.js";
import type { AudioLevel } from "../lib/audio-level.js";
import type { Store } from "../state/store.js";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;

export interface StartShareOptions {
  sourceId: string;
  excludePid: number | null;
  qualityId: string;
  fps: number;
}

export interface SwitchSourceOptions {
  sourceId: string;
  qualityId: string;
  fps: number;
}

export interface CaptureApi {
  startShare(opts: StartShareOptions): Promise<MediaStream>;
  switchSource(opts: SwitchSourceOptions, replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>): Promise<void>;
  stopShare(): void;
  getActiveStream(): MediaStream | null;
  setMuted(muted: boolean): void;
  getAudioLevelRef(): { current: AudioLevel };
}

// chromeMediaSource desktop capture uses the legacy "mandatory" constraint
// style, including for resolution/frame rate -- min===max pins the exact
// value rather than treating it as a mere hint (unlike the modern bare
// {width, height, frameRate} constraint syntax web/src/host.ts uses for
// getDisplayMedia).
function buildDesktopVideoMandatory(sourceId: string, qualityId: string, fps: number): Record<string, unknown> {
  const preset = findQualityPreset(qualityId);
  const mandatory: Record<string, unknown> = {
    chromeMediaSource: "desktop",
    chromeMediaSourceId: sourceId,
    minWidth: preset.width,
    maxWidth: preset.width,
    minHeight: preset.height,
    maxHeight: preset.height,
  };
  if (fps) mandatory.maxFrameRate = fps;
  return mandatory;
}

// MediaStreamTrackGenerator (Insertable Streams for MediaStreamTrack) is a
// Chromium-only, still-experimental API with no entry in TypeScript's DOM
// lib (any version) -- ambient-declared here purely so the identifier
// resolves; the runtime object comes from Electron/Chromium itself.
declare global {
  class MediaStreamTrackGenerator extends MediaStreamTrack {
    constructor(init: { kind: "audio" | "video" });
    readonly writable: WritableStream<AudioData | VideoFrame>;
  }
}

function startNativeAudioTrack(
  pid: number,
  onSample: (samples: Float32Array) => void,
): Promise<{ track: MediaStreamTrack; stop: () => void }> {
  return new Promise((resolve, reject) => {
    if (typeof MediaStreamTrackGenerator === "undefined") {
      reject(new Error("MediaStreamTrackGenerator is not available in this Electron/Chromium build"));
      return;
    }
    const generator = new MediaStreamTrackGenerator({ kind: "audio" });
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
      const frameCount = frameCountOrError as number;
      onSample(samples);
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
          // API, cast past it" idiom as the `mandatory` constraints casts
          // above; no behavior change, `samples` is still passed as-is.
          data: samples as unknown as BufferSource,
        });
        timestampUs += Math.round((frameCount / SAMPLE_RATE) * 1e6);
        writer.write(audioData);
      } catch (err) {
        console.error("AudioData write failed during share:", err);
      }
    });

    window.vsblDesktop.startAudioCapture(pid, true);

    setTimeout(() => {
      if (!settled) {
        settled = true;
        unsubscribe();
        reject(new Error("audio capture did not start within 5s"));
      }
    }, 5000);
  });
}

export function createCapture(store: Store): CaptureApi {
  let activeStream: MediaStream | null = null;
  let stopAudioSession: (() => void) | null = null;
  // Written on every PCM callback (far too often for React state); the
  // meter (Task 18) reads this directly via requestAnimationFrame instead
  // of subscribing to the store, per spec §5.3.
  const audioLevelRef: { current: AudioLevel } = { current: { rms: 0, peak: 0, fraction: 0 } };

  async function startShare(opts: StartShareOptions): Promise<MediaStream> {
    const platform = await window.vsblDesktop.checkPlatformSupported();
    if (!platform.supported) throw new Error(platform.reason ?? "plataforma não suportada");

    const mandatory = buildDesktopVideoMandatory(opts.sourceId, opts.qualityId, opts.fps);
    const videoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } } as unknown as MediaStreamConstraints);
    const videoTrack = videoStream.getVideoTracks()[0];
    const combined = new MediaStream([videoTrack]);

    if (opts.excludePid !== null) {
      try {
        const session = await startNativeAudioTrack(opts.excludePid, (samples) => {
          audioLevelRef.current = computeLevel(samples);
        });
        combined.addTrack(session.track);
        stopAudioSession = session.stop;
        store.patch({ audio: { status: "on" } });
      } catch (err) {
        console.error("audio capture failed, continuing video-only:", err);
        store.patch({ audio: { status: "unavailable", reason: "capture-failed" } });
      }
    } else {
      store.patch({ audio: { status: "unavailable", reason: "no-app-selected" } });
    }

    activeStream = combined;
    return combined;
  }

  async function switchSource(
    opts: SwitchSourceOptions,
    replaceVideoTrack: (track: MediaStreamTrack) => Promise<void>,
  ): Promise<void> {
    if (!activeStream) throw new Error("no active share to switch source on");
    const mandatory = buildDesktopVideoMandatory(opts.sourceId, opts.qualityId, opts.fps);
    const newVideoStream = await navigator.mediaDevices.getUserMedia({ video: { mandatory } } as unknown as MediaStreamConstraints);
    const newTrack = newVideoStream.getVideoTracks()[0];
    // Capture the outgoing track *before* mutating activeStream, and send
    // the PeerHub-level swap *before* touching the local stream/stopping
    // the old track -- this exact ordering is what desktop/renderer/
    // renderer.js's performSwitchSource() was fixed to do (see the 2026-09-21
    // "fix(desktop): host-side reconnect retry..." commit); reordering it
    // reintroduces that bug (stopping the track the sender is still using).
    const oldTrack = activeStream.getVideoTracks()[0];
    await replaceVideoTrack(newTrack);
    activeStream.removeTrack(oldTrack);
    activeStream.addTrack(newTrack);
    oldTrack.stop();
  }

  function stopShare(): void {
    if (!activeStream) return;
    activeStream.getTracks().forEach((track) => track.stop());
    stopAudioSession?.();
    stopAudioSession = null;
    activeStream = null;
    audioLevelRef.current = { rms: 0, peak: 0, fraction: 0 };
    store.patch({ audio: { status: "unavailable", reason: "no-app-selected" } });
  }

  function getActiveStream(): MediaStream | null {
    return activeStream;
  }

  function setMuted(muted: boolean): void {
    const audioTrack = activeStream?.getAudioTracks()[0];
    if (!audioTrack) return;
    audioTrack.enabled = !muted;
    store.patch({ audio: muted ? { status: "muted" } : { status: "on" } });
  }

  function getAudioLevelRef(): { current: AudioLevel } {
    return audioLevelRef;
  }

  return { startShare, switchSource, stopShare, getActiveStream, setMuted, getAudioLevelRef };
}
