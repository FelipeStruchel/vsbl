let activeStream: MediaStream | null = null;

export function getActiveStream(): MediaStream | null {
  return activeStream;
}

export async function startCapture(): Promise<MediaStream> {
  activeStream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 60 },
    audio: true,
  });
  return activeStream;
}

export function stopCapture(): void {
  activeStream?.getTracks().forEach((t) => t.stop());
  activeStream = null;
}
