// web/src/services/session.ts
import { Signaling } from "../signaling.js";
import { PeerHub, RetryScheduler } from "../rtc.js";
import { buildRTCConfiguration } from "../ice.js";
import { startCapture, switchVideoSource, getActiveStream, stopCapture, onCaptureEnded } from "../host.js";
import type { IceServer, PeerInfo } from "../protocol.js";
import type { QualityPreset } from "../quality.js";
import type { Store } from "../state/store.js";

export interface SessionApi {
  joinRoom(slug: string, password?: string, username?: string): void;
  /** Re-submits join-room on the *existing* connected socket after a
   * password-required/incorrect error -- does not recreate the Signaling
   * instance (matches today's renderPasswordPrompt behavior exactly). */
  retryWithPassword(password: string): void;
  /** Used both by the owner's automatic first-time setup and by the later
   * "Compartilhar" button -- one code path for "about to start sending
   * video" (design §4.3). */
  startSharing(quality: QualityPreset, fps: number): Promise<void>;
  stopSharing(): void;
  switchSource(): Promise<void>;
  disconnect(): void;
}

export function createSession(store: Store, clientId: string): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  let currentUsername: string | undefined;
  let currentQuality: QualityPreset | null = null;
  let currentFps: number | null = null;

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    const stream = getActiveStream();
    if (store.getSnapshot().selfSharing && stream) {
      void hub?.offer(peerId, stream);
    } else {
      signaling?.signal(peerId, { renegotiate: true });
    }
  }
  const retryScheduler = new RetryScheduler(reconnect);

  function makeHub(iceServers: IceServer[]): PeerHub {
    return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
      onTrack: (peerId, stream) => {
        store.updatePeer(peerId, { stream, sharing: true });
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().peers.get(peerId);
        store.updatePeer(peerId, { state, metrics: existing?.metrics });
        if (state === "connected") {
          retryScheduler.recovered(peerId);
          return;
        }
        // "connecting"/"new" are ordinary steps on the way to "connected",
        // not a lost connection (matches web/src/main.ts's original logic).
        if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
        store.updatePeer(peerId, { stream: null });
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        store.updatePeer(peerId, { metrics });
      },
    });
  }

  // Deliberately does not close `hub` -- a connection to a peer who is also
  // sending *me* a stream must survive the browser's native "Stop sharing"
  // button, same as a manual stopSharing() call below (fixes a gap in the
  // pre-restyle web/main.ts, which called hub?.closeAll() here -- correct
  // only in the pre-spec-3 single-presenter model, wrong now that other
  // peers may independently be sending streams too).
  onCaptureEnded(() => {
    stopCapture();
    signaling?.stopSharing();
    store.patch({ selfSharing: false, selfStream: null });
  });

  function joinRoom(slug: string, password?: string, username?: string): void {
    // Clears any error left over from a previous attempt on this same Room
    // mount (e.g. "sala cheia") -- without this, a successful retry would
    // leave the old error banner on screen forever (final review Important
    // #2). A room change entirely (different slug) also clears it via
    // Room.tsx's own mount-effect reset; this covers the same-room retry.
    store.patch({ error: null });
    currentSlug = slug;
    currentPassword = password;
    currentUsername = username;
    signaling = new Signaling(location.origin, clientId);
    const s = signaling;

    s.on("room-joined", (m) => {
      if (signaling !== s) return;
      hub?.closeAll();
      retryScheduler.clear();
      store.clearPeers();
      hub = makeHub(m.iceServers);
      for (const p of m.peers) {
        store.updatePeer(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
      }
      const activeStream = getActiveStream();
      if (activeStream) {
        // Reconnect mid-share: re-offer to everyone and re-announce, no
        // fresh quality/fps ask -- matches desktop's session.ts.
        signaling?.startSharing();
        for (const p of m.peers) void hub.offer(p.id, activeStream);
        store.patch({
          entered: true, joining: false, status: "online",
          isOwner: m.isOwner, username: m.username,
          selfSharing: true, shareSetupOpen: false,
        });
        return;
      }
      store.patch({
        entered: true, joining: false, status: "online",
        isOwner: m.isOwner, username: m.username,
        shareSetupOpen: m.isOwner, shareSetupCancelable: false,
      });
    });

    s.on("peer-joined", (m: PeerInfo) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
      const stream = getActiveStream();
      if (store.getSnapshot().selfSharing && stream) void hub?.offer(m.id, stream);
    });

    s.on("peer-sharing", (m) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { sharing: true });
    });

    s.on("peer-stopped-sharing", (m) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { sharing: false, stream: null });
      hub?.close(m.id);
      retryScheduler.stop(m.id);
    });

    s.on("signal", (m) => {
      if (signaling !== s) return;
      const data = m.data as any;
      const stream = getActiveStream();
      if (data?.renegotiate && store.getSnapshot().selfSharing && stream) {
        hub?.reset(m.from);
        void hub?.offer(m.from, stream);
        return;
      }
      void hub?.accept(m.from, data);
    });

    s.on("peer-left", (m) => {
      if (signaling !== s) return;
      store.removePeer(m.id);
      hub?.close(m.id);
      retryScheduler.stop(m.id);
    });

    s.on("error-msg", (m) => {
      if (signaling !== s) return;
      if (m.code === "password-required" || m.code === "password-incorrect") {
        store.patch({
          joining: false,
          gateStep: "password",
          passwordError: m.code === "password-incorrect" ? "senha incorreta" : null,
        });
        return;
      }
      store.patch({ joining: false, error: m.message });
    });

    s.onConnect(() => s.joinRoom(slug, currentPassword, currentUsername));
    s.onReconnect(() => store.patch({ status: "online" }));
    s.onDisconnect(() => store.patch({ status: "reconnecting" }));
    s.onConnectError(() => store.patch({ status: "reconnecting" }));
    s.connect();
  }

  function retryWithPassword(password: string): void {
    if (!signaling || !currentSlug) return;
    currentPassword = password;
    store.patch({ joining: true, error: null });
    signaling.joinRoom(currentSlug, password, currentUsername);
  }

  async function startSharing(quality: QualityPreset, fps: number): Promise<void> {
    store.patch({ error: null });
    currentQuality = quality;
    currentFps = fps;
    let stream: MediaStream;
    try {
      stream = await startCapture({ width: quality.width, height: quality.height, frameRate: fps });
    } catch {
      store.patch({ error: "captura de tela negada — tente novamente" });
      return;
    }
    store.patch({ selfSharing: true, selfStream: stream, shareSetupOpen: false });
    signaling?.startSharing();
    for (const id of store.getSnapshot().peers.keys()) void hub?.offer(id, stream);
  }

  function stopSharing(): void {
    stopCapture();
    signaling?.stopSharing();
    store.patch({ selfSharing: false, selfStream: null });
  }

  async function switchSource(): Promise<void> {
    if (!hub || !currentQuality || currentFps === null) return;
    // Canceling the "choose a source" picker (or any other getDisplayMedia
    // failure) rejects switchVideoSource -- caught here, matching the
    // pre-restyle web/main.ts, so it becomes a logged, handled error instead
    // of an unhandled promise rejection (final review Important #3;
    // LiveRoom.tsx's onSwitchSource discards this promise with `void`, with
    // no .catch of its own).
    try {
      const newTrack = await switchVideoSource({
        width: currentQuality.width,
        height: currentQuality.height,
        frameRate: currentFps,
      });
      await hub.replaceVideoTrack(newTrack);
      const stream = getActiveStream();
      if (stream) store.patch({ selfStream: stream });
    } catch (err) {
      console.error("switchVideoSource failed:", err);
    }
  }

  function disconnect(): void {
    if (store.getSnapshot().selfSharing) stopCapture();
    signaling?.disconnect();
  }

  return { joinRoom, retryWithPassword, startSharing, stopSharing, switchSource, disconnect };
}
