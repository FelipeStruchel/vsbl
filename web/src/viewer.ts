/** Attach a remote stream to a tile's <video>, honouring the autoplay policy. */
export async function attachStream(
  videoEl: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  videoEl.srcObject = stream;
  videoEl.autoplay = true;
  videoEl.playsInline = true;
  try {
    await videoEl.play();
    delete videoEl.dataset.needsGesture;
  } catch {
    // Autoplay still blocked — mark the tile so the UI can offer an unmute click.
    videoEl.dataset.needsGesture = "true";
  }
}
