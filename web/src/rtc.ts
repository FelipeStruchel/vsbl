export type SignalSender = (to: string, data: unknown) => void;

export interface ConnectionMetrics {
  /** Round-trip time on the active candidate pair, in ms; null until known. */
  rttMs: number | null;
  /** Decoded frame rate of the inbound video track; null until known. */
  fps: number | null;
}

export interface PeerHandlers {
  onTrack?: (peerId: string, stream: MediaStream) => void;
  onState?: (peerId: string, state: RTCPeerConnectionState) => void;
  onMetrics?: (peerId: string, metrics: ConnectionMetrics) => void;
}

const METRICS_POLL_MS = 1000;

/** Reorders a video transceiver's codec list so H.264 is tried first.
 * WebRTC's default negotiation commonly lands on VP8/VP9, which have far
 * less hardware-encoder availability than H.264 (Media Foundation on
 * Windows, VideoToolbox on macOS) -- left alone, a screen share silently
 * falls back to software encoding and starves the host's CPU. The rest of
 * the codec list is kept (just reordered), so negotiation can still fall
 * through to it if H.264 isn't actually usable for some reason. */
function preferH264(transceiver: RTCRtpTransceiver): void {
  const caps = RTCRtpSender.getCapabilities?.("video");
  if (!caps) return;
  const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === "video/h264");
  if (h264.length === 0) return;
  const rest = caps.codecs.filter((c) => c.mimeType.toLowerCase() !== "video/h264");
  transceiver.setCodecPreferences([...h264, ...rest]);
}

export class PeerHub {
  private pcs = new Map<string, RTCPeerConnection>();
  /** Candidates that arrived before the peer had a remoteDescription. */
  private pending = new Map<string, RTCIceCandidateInit[]>();
  private metricsTimers = new Map<string, ReturnType<typeof setInterval>>();

  constructor(
    private config: RTCConfiguration,
    private send: SignalSender,
    private handlers: PeerHandlers = {},
  ) {}

  private ensure(peerId: string): RTCPeerConnection {
    const existing = this.pcs.get(peerId);
    if (existing) return existing;
    const pc = new RTCPeerConnection(this.config);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send(peerId, { candidate: e.candidate });
    };
    pc.ontrack = (e) => this.handlers.onTrack?.(peerId, e.streams[0]);
    pc.onconnectionstatechange = () =>
      this.handlers.onState?.(peerId, pc.connectionState);
    this.pcs.set(peerId, pc);

    if (this.handlers.onMetrics) {
      const timer = setInterval(() => {
        void this.readMetrics(pc).then((m) => this.handlers.onMetrics?.(peerId, m));
      }, METRICS_POLL_MS);
      this.metricsTimers.set(peerId, timer);
    }

    return pc;
  }

  /** RTCStatsReport's values are typed `any` by lib.dom.d.ts — the shape is
   * a discriminated union keyed by `.type` that TS doesn't model further. */
  private async readMetrics(pc: RTCPeerConnection): Promise<ConnectionMetrics> {
    const metrics: ConnectionMetrics = { rttMs: null, fps: null };
    const stats = await pc.getStats();
    stats.forEach((report) => {
      if (report.type === "candidate-pair" && report.state === "succeeded" && report.nominated) {
        if (typeof report.currentRoundTripTime === "number") {
          metrics.rttMs = Math.round(report.currentRoundTripTime * 1000);
        }
      } else if (report.type === "inbound-rtp" && report.kind === "video") {
        if (typeof report.framesPerSecond === "number") {
          metrics.fps = Math.round(report.framesPerSecond);
        }
      }
    });
    return metrics;
  }

  /** Drain the candidates buffered while the remote description was missing. */
  private async flushCandidates(peerId: string, pc: RTCPeerConnection): Promise<void> {
    const queued = this.pending.get(peerId);
    if (!queued?.length) return;
    this.pending.delete(peerId);
    for (const c of queued) {
      await pc
        .addIceCandidate(c)
        .catch((err) => console.warn("addIceCandidate failed", err));
    }
  }

  /** Host side: attach the captured tracks and send an offer. */
  async offer(peerId: string, stream: MediaStream): Promise<void> {
    const pc = this.ensure(peerId);
    for (const t of stream.getTracks()) {
      const already = pc.getSenders().some((s) => s.track === t);
      if (!already) pc.addTrack(t, stream);
    }
    const videoTransceiver = pc.getTransceivers().find((t) => t.sender.track?.kind === "video");
    if (videoTransceiver) preferH264(videoTransceiver);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.send(peerId, { sdp: pc.localDescription });
  }

  /** Either side: consume an incoming {sdp} or {candidate} blob. */
  async accept(peerId: string, data: any): Promise<void> {
    const pc = this.ensure(peerId);
    if (data?.sdp) {
      await pc.setRemoteDescription(data.sdp);
      await this.flushCandidates(peerId, pc);
      if (data.sdp.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.send(peerId, { sdp: pc.localDescription });
      }
    } else if (data?.candidate) {
      if (!pc.remoteDescription) {
        // setRemoteDescription is still in flight — buffer instead of losing it.
        const queued = this.pending.get(peerId) ?? [];
        queued.push(data.candidate);
        this.pending.set(peerId, queued);
        return;
      }
      await pc
        .addIceCandidate(data.candidate)
        .catch((err) => console.warn("addIceCandidate failed", err));
    }
  }

  close(peerId: string): void {
    this.pcs.get(peerId)?.close();
    this.pcs.delete(peerId);
    this.pending.delete(peerId);
    const timer = this.metricsTimers.get(peerId);
    if (timer !== undefined) {
      clearInterval(timer);
      this.metricsTimers.delete(peerId);
    }
  }

  reset(peerId: string): void { this.close(peerId); }
  closeAll(): void { for (const id of [...this.pcs.keys()]) this.close(id); }
  has(peerId: string): boolean { return this.pcs.has(peerId); }

  /** Swaps the outgoing video track on every connected peer via
   * RTCRtpSender.replaceTrack -- a native renegotiation-free track swap, so
   * switching source mid-share doesn't drop/reconnect any viewer. */
  async replaceVideoTrack(newTrack: MediaStreamTrack): Promise<void> {
    for (const pc of this.pcs.values()) {
      const sender = pc.getSenders().find((s) => s.track?.kind === "video");
      if (sender) await sender.replaceTrack(newTrack);
    }
  }
}
