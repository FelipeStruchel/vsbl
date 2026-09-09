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

export async function startCapture(): Promise<MediaStream> {
  activeStream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 60 },
    audio: true,
  });
  endedFired = false;
  activeStream.getVideoTracks()[0]?.addEventListener("ended", () => {
    if (endedFired) return;
    endedFired = true;
    endedHandler?.();
  });
  return activeStream;
}

export function stopCapture(): void {
  // Deliberate teardown: suppress any "ended" that a UA might still deliver.
  endedFired = true;
  activeStream?.getTracks().forEach((t) => t.stop());
  activeStream = null;
}
