/** Attach a remote stream to a tile's <video>, honouring the autoplay policy. */
export async function attachStream(
  videoEl: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  // pc.ontrack fires once per track (video and audio arrive as separate
  // events), each invoking this with the *same* stream object. Reassigning
  // srcObject to an already-attached stream still re-triggers the media load
  // algorithm, aborting any in-flight play() and racing a second one against
  // it -- the loser's .then()/.catch() can settle after the winner's,
  // leaving data-needsGesture stuck out of sync with the element's real
  // paused state. Skip the redundant reattach entirely.
  if (videoEl.srcObject === stream) return;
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
