let activeStream: MediaStream | null = null;
let endedHandler: (() => void) | null = null;
let endedFired = false;

export function getActiveStream(): MediaStream | null {
  return activeStream;
}

/**
 * Register the callback fired when the capture ends on its own — i.e. the user
 * clicked the browser's native "Stop sharing" (design §7.2). Ending a track does
 * not change any `RTCPeerConnection.connectionState`, so this is the only signal
 * the host gets. Only one handler is kept; the last registration wins.
 */
export function onCaptureEnded(cb: () => void): void {
  endedHandler = cb;
}

export interface CaptureOptions {
  width?: number;
  height?: number;
  frameRate?: number;
}

function buildVideoConstraints(options: CaptureOptions): MediaTrackConstraints {
  // Bare numeric constraints (not {ideal: ...} / {exact: ...}) are treated as
  // "ideal" by the spec -- best-effort, not a hard failure if the display or
  // encoder can't hit the exact value.
  const video: MediaTrackConstraints = { frameRate: options.frameRate ?? 60 };
  if (options.width) video.width = options.width;
  if (options.height) video.height = options.height;
  return video;
}

function wireEndedDetection(videoTrack: MediaStreamTrack): void {
  endedFired = false;
  videoTrack.addEventListener("ended", () => {
    if (endedFired) return;
    endedFired = true;
    endedHandler?.();
  });
}

export async function startCapture(options: CaptureOptions = {}): Promise<MediaStream> {
  const video = buildVideoConstraints(options);
  try {
    activeStream = await navigator.mediaDevices.getDisplayMedia({ video, audio: true });
  } catch (err) {
    // Chrome on Windows intermittently fails to start WASAPI loopback audio
    // ("NotReadableError: Could not start audio source") even though video
    // capture is fine — retry video-only rather than losing the whole share.
    if (err instanceof DOMException && err.name === "NotReadableError") {
      activeStream = await navigator.mediaDevices.getDisplayMedia({ video, audio: false });
    } else {
      throw err;
    }
  }
  wireEndedDetection(activeStream.getVideoTracks()[0]);
  return activeStream;
}

/**
 * Re-prompts the browser's screen/window picker and swaps just the video
 * track of the current share -- the existing audio track (if any) and the
 * RTCPeerConnections keep running undisturbed; the caller is responsible for
 * pushing the returned track into PeerHub.replaceVideoTrack().
 */
export async function switchVideoSource(options: CaptureOptions = {}): Promise<MediaStreamTrack> {
  if (!activeStream) {
    throw new Error("no active capture to switch");
  }
  const newStream = await navigator.mediaDevices.getDisplayMedia({
    video: buildVideoConstraints(options),
    audio: false,
  });
  const newVideoTrack = newStream.getVideoTracks()[0];

  const oldVideoTrack = activeStream.getVideoTracks()[0];
  if (oldVideoTrack) {
    activeStream.removeTrack(oldVideoTrack);
    oldVideoTrack.stop();
  }
  activeStream.addTrack(newVideoTrack);
  wireEndedDetection(newVideoTrack);

  return newVideoTrack;
}

export function stopCapture(): void {
  // Deliberate teardown: suppress any "ended" that a UA might still deliver.
  endedFired = true;
  activeStream?.getTracks().forEach((t) => t.stop());
  activeStream = null;
}
