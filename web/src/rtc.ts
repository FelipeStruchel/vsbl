export type SignalSender = (to: string, data: unknown) => void;

export interface PeerHandlers {
  onTrack?: (peerId: string, stream: MediaStream) => void;
  onState?: (peerId: string, state: RTCPeerConnectionState) => void;
}

export class PeerHub {
  private pcs = new Map<string, RTCPeerConnection>();
  /** Candidates that arrived before the peer had a remoteDescription. */
  private pending = new Map<string, RTCIceCandidateInit[]>();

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
    return pc;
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
  }

  reset(peerId: string): void { this.close(peerId); }
  closeAll(): void { for (const id of [...this.pcs.keys()]) this.close(id); }
  has(peerId: string): boolean { return this.pcs.has(peerId); }
}
