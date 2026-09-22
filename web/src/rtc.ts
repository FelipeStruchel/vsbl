export type SignalSender = (to: string, data: unknown) => void;

export type QualityLimitation = "none" | "bandwidth" | "cpu" | "other" | null;

export interface ConnectionMetrics {
  /** Round-trip time on the active candidate pair, in ms; null until known. */
  rttMs: number | null;
  /** Decoded (viewer) or encoded (host) frame rate; null until known. */
  fps: number | null;
  /** Host-only: why the outbound encode is capped, if it is. Always "none"
   * or null on a viewer's inbound-only connection. */
  limitation: QualityLimitation;
}

export interface PeerHandlers {
  onTrack?: (peerId: string, stream: MediaStream) => void;
  onState?: (peerId: string, state: RTCPeerConnectionState) => void;
  onMetrics?: (peerId: string, metrics: ConnectionMetrics) => void;
}

const METRICS_POLL_MS = 1000;

const sameCodec = (a: RTCRtpCodec, b: RTCRtpCodec): boolean =>
  a.mimeType === b.mimeType &&
  a.clockRate === b.clockRate &&
  a.channels === b.channels &&
  a.sdpFmtpLine === b.sdpFmtpLine;

/** Reorders a video transceiver's codec list so H.264 is tried first.
 * WebRTC's default negotiation commonly lands on VP8/VP9, which have far
 * less hardware-encoder availability than H.264 (Media Foundation on
 * Windows, VideoToolbox on macOS) -- left alone, a screen share silently
 * falls back to software encoding and starves the host's CPU. The rest of
 * the codec list is kept (just reordered), so negotiation can still fall
 * through to it if H.264 isn't actually usable for some reason.
 *
 * Measured on the packaged Electron desktop host: RTCRtpSender.getCapabilities
 * and RTCRtpReceiver.getCapabilities return different H.264 entries on
 * Windows (send/receive codec support is asymmetric there), but
 * setCodecPreferences validates against BOTH sets and throws
 * InvalidModificationError for any entry missing from either one -- so
 * building the list from sender capabilities alone can (and here, does)
 * reject the whole call. Intersecting the two first is the documented
 * Chromium-safe way to build this list. */
function preferH264(transceiver: RTCRtpTransceiver): void {
  const sendCodecs = RTCRtpSender.getCapabilities?.("video")?.codecs;
  const recvCodecs = RTCRtpReceiver.getCapabilities?.("video")?.codecs;
  if (!sendCodecs || !recvCodecs) return;
  const usable = sendCodecs.filter((c) => recvCodecs.some((r) => sameCodec(c, r)));
  const h264 = usable.filter((c) => c.mimeType.toLowerCase() === "video/h264");
  if (h264.length === 0) return;
  const rest = usable.filter((c) => c.mimeType.toLowerCase() !== "video/h264");
  try {
    transceiver.setCodecPreferences([...h264, ...rest]);
  } catch (err) {
    // Last-resort safety net: if some other codec-capability quirk still
    // rejects this list, fall back to the default order rather than
    // failing the whole offer over a preference. That throw happens inside
    // offer() (an async function), so left uncaught it turns the entire
    // offer into a rejected promise -- callers fire-and-forget offer() with
    // `void`, so the SDP offer would otherwise silently never get sent and
    // the viewer would never connect.
    console.warn("preferH264: setCodecPreferences rejected, keeping default codec order", err);
  }
}

const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

/** Retries a lost peer connection with backoff for as long as it stays
 * lost, instead of giving up after one attempt -- a real "internet caiu e
 * voltou" outage can easily outlast a single retry fired the moment ICE
 * first reports disconnected/failed. Shared by web/src/main.ts (viewer +
 * browser host) and desktop/renderer/signaling-entry.ts (desktop host) so
 * the retry behavior can't silently diverge between them the way it did
 * before -- the desktop app had no reconnect logic at all here, because
 * this loop used to live duplicated (and once, only half-duplicated)
 * inline in each caller. */
export class RetryScheduler {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private attempts = new Map<string, number>();

  constructor(private reconnect: (peerId: string) => void) {}

  /** Call when a peer's connection is lost (disconnected/failed/closed). */
  lost(peerId: string): void {
    if (this.timers.has(peerId)) return; // already retrying this peer
    const n = this.attempts.get(peerId) ?? 0;
    const delay = RETRY_DELAYS_MS[Math.min(n, RETRY_DELAYS_MS.length - 1)];
    const timer = setTimeout(() => {
      this.timers.delete(peerId);
      this.attempts.set(peerId, n + 1);
      this.reconnect(peerId);
      // No success/failure callback from reconnect() itself -- the caller's
      // own onState handler will call lost() again if this attempt also
      // fails, continuing the backoff, or recovered() if it worked.
    }, delay);
    this.timers.set(peerId, timer);
  }

  /** Call when a peer reaches "connected" -- resets backoff for next time. */
  recovered(peerId: string): void {
    this.stop(peerId);
    this.attempts.delete(peerId);
  }

  /** Call when a peer is gone for good (peer-left) -- stop retrying it. */
  stop(peerId: string): void {
    const t = this.timers.get(peerId);
    if (t !== undefined) {
      clearTimeout(t);
      this.timers.delete(peerId);
    }
  }

  /** Call when every pending retry belongs to a stale hub generation (e.g. a
   * fresh room-joined tore down and replaced the whole PeerHub). */
  clear(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.attempts.clear();
  }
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
    const metrics: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };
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
      } else if (report.type === "outbound-rtp" && report.kind === "video") {
        if (typeof report.framesPerSecond === "number") {
          metrics.fps = Math.round(report.framesPerSecond);
        }
        if (typeof report.qualityLimitationReason === "string") {
          metrics.limitation = report.qualityLimitationReason as ConnectionMetrics["limitation"];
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
