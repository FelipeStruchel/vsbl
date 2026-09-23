// desktop/renderer/services/session.ts
import { Signaling } from "../../../web/src/signaling.js";
import { PeerHub, RetryScheduler } from "../../../web/src/rtc.js";
import { genSlug, buildRTCConfiguration } from "../../../web/src/ice.js";
import { roomIdentity } from "../../../web/src/brand/room-identity.js";
import type { IceServer, PeerInfo } from "../../../web/src/protocol.js";
import { viewerHealth } from "../lib/viewer-health.js";
import type { Store } from "../state/store.js";

// The real deployed vsbl site (see DEPLOY.md) -- Caddy serves the web app
// and proxies /socket.io on the same origin, so one URL covers both
// signaling and the shareable viewer link.
const SIGNALING_URL = "https://vmi3248034.contaboserver.net";
const ROOM_BASE_URL = "https://vmi3248034.contaboserver.net";
const JOIN_TIMEOUT_MS = 10_000;

function applyAccentColor(color: ReturnType<typeof roomIdentity>["color"]): void {
  document.documentElement.style.setProperty("--accent", `var(--room-${color})`);
}

export interface RoomReadyInfo {
  slug: string;
  url: string;
}

export interface SessionApi {
  /** Generates a local slug (idempotent) and reflects its name/color into
   * the store, without connecting to anything -- the room name shows in
   * the setup view before "Ir ao vivo" is clicked. */
  ensureLocalRoom(): string;
  /** Connects and joins an explicit slug (creating the room if it's new),
   * resolving once room-joined confirms. Rejects after JOIN_TIMEOUT_MS, on
   * error-msg, or (when expectExisting is true) if the server reports the
   * room was just created -- meaning no room with that slug existed, so
   * this wasn't really a join at all ("Entrar com um link" sets this to
   * distinguish "joined an existing room" from "typo'd a link and silently
   * created an empty one"). */
  joinRoom(slug: string, password?: string, username?: string, expectExisting?: boolean): Promise<RoomReadyInfo>;
  /** connect() is joinRoom() under ensureLocalRoom()'s locally-generated
   * slug -- what "Ir ao vivo" calls when creating a fresh room. */
  connect(password?: string, username?: string): Promise<RoomReadyInfo>;
  /** Announces this peer is presenting now (spec 3 §2/§3: a live toggle,
   * not a join-time role) and offers the given stream to every peer
   * currently in the room. */
  startSharing(stream: MediaStream): void;
  /** Announces this peer stopped presenting. Does NOT leave the room and
   * does NOT close any peer connection -- a connection that's also
   * carrying an inbound stream from someone else must survive this. */
  stopSharing(): void;
  replaceVideoTrack(track: MediaStreamTrack): Promise<void>;
  leaveRoom(): void;
}

export function createSession(store: Store, clientId: string): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let currentStream: MediaStream | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  let selfSharing = false;

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    if (currentStream && selfSharing) void hub?.offer(peerId, currentStream);
    else signaling?.signal(peerId, { renegotiate: true });
  }
  const retryScheduler = new RetryScheduler(reconnect);

  // navigator.onLine only ever flips the store to/from "offline" -- the
  // signaling handlers below (onConnect/onReconnect/onDisconnect/
  // onConnectError) own every other transition, so a real socket outage
  // while the OS still reports a live network correctly shows
  // "reconnecting", not "offline".
  window.addEventListener("offline", () => store.patch({ connection: "offline" }));
  window.addEventListener("online", () => {
    if (store.getSnapshot().connection === "offline") store.patch({ connection: "reconnecting" });
  });

  let windowVisible = true;
  window.vsblDesktop.onVisibilityChange((visible) => {
    windowVisible = visible;
  });

  function makeHub(iceServers: IceServer[]): PeerHub {
    return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
      onTrack: (peerId, stream) => {
        // This peer is now known to be sending a real stream -- render it.
        // `sharing: true` here is a safety net in case the track somehow
        // arrives before the peer-sharing announcement is processed; the
        // normal path already sets it from that event.
        store.updatePeer(peerId, { stream, sharing: true });
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().peers.get(peerId);
        const metrics = existing?.metrics ?? { rttMs: null, fps: null, limitation: null };
        store.updatePeer(peerId, {
          state,
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
        if (state === "connected") {
          retryScheduler.recovered(peerId);
          return;
        }
        // Same "connecting"/"new" exclusion as web/src/main.ts's onState --
        // those are ordinary steps on the way to "connected", not a lost
        // connection.
        if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
        // A genuinely broken connection is useless in either direction --
        // close and retry regardless of who was sending what over it.
        store.updatePeer(peerId, { stream: null });
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        if (!windowVisible) return;
        const state = store.getSnapshot().peers.get(peerId)?.state ?? "new";
        store.updatePeer(peerId, {
          metrics,
          health: viewerHealth({
            state,
            rttMs: metrics.rttMs,
            fps: metrics.fps,
            targetFps: store.getSnapshot().fps,
            limitation: metrics.limitation,
          }),
        });
      },
    });
  }

  function roomUrl(slug: string, password?: string): string {
    return password
      ? `${ROOM_BASE_URL}/room/${slug}#pwd=${encodeURIComponent(password)}`
      : `${ROOM_BASE_URL}/room/${slug}`;
  }

  function ensureLocalRoom(): string {
    if (currentSlug) return currentSlug;
    currentSlug = genSlug();
    const identity = roomIdentity(currentSlug);
    store.patch({ slug: currentSlug, roomName: identity.name });
    applyAccentColor(identity.color);
    return currentSlug;
  }

  function joinRoom(
    slug: string,
    password?: string,
    username?: string,
    expectExisting = false,
  ): Promise<RoomReadyInfo> {
    currentSlug = slug;
    const identity = roomIdentity(slug);
    store.patch({ slug, roomName: identity.name });
    applyAccentColor(identity.color);
    currentPassword = password;
    signaling = new Signaling(SIGNALING_URL, clientId);
    const s = signaling;

    return new Promise((resolve, reject) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        s.disconnect();
        if (signaling === s) signaling = null;
        reject(new Error("timed out waiting for room-joined"));
      }, JOIN_TIMEOUT_MS);

      s.on("room-joined", (m) => {
        if (signaling !== s) return;
        if (expectExisting && m.roomCreated) {
          if (!settled) {
            settled = true;
            clearTimeout(timeout);
            s.disconnect();
            if (signaling === s) signaling = null;
            reject(new Error("Nenhuma sala com esse link foi encontrada; uma nova foi criada."));
          }
          return;
        }
        hub?.closeAll();
        retryScheduler.clear();
        store.clearPeers();
        hub = makeHub(m.iceServers);
        for (const p of m.peers) {
          store.updatePeer(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
        }
        if (selfSharing && currentStream) {
          // Already sharing (e.g. a reconnect mid-share) -- re-offer the stream
          // to every peer AND re-announce to the server, mirroring
          // web/src/main.ts's equivalent branch. Without the re-announce, the
          // server's authoritative `sharing` flag for this peer would incorrectly
          // read false until the next peer's onTrack safety net corrects it.
          signaling?.startSharing();
          for (const p of m.peers) void hub.offer(p.id, currentStream);
        }
        store.patch({ connection: "online", url: roomUrl(slug, currentPassword), isOwner: m.isOwner, username: m.username });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({ slug, url: roomUrl(slug, currentPassword) });
        }
      });

      s.on("peer-joined", (m: PeerInfo) => {
        if (signaling !== s) return;
        store.updatePeer(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
        if (selfSharing && currentStream) void hub?.offer(m.id, currentStream);
      });

      s.on("peer-sharing", (m) => {
        if (signaling !== s) return;
        store.updatePeer(m.id, { sharing: true });
        // The sharer offers to everyone already in the room from their
        // side; this client just waits for that offer via signal/onTrack.
      });

      s.on("peer-stopped-sharing", (m) => {
        if (signaling !== s) return;
        // Clears the tile without touching the underlying connection --
        // see this task's header note on why closing here would be wrong.
        store.updatePeer(m.id, { sharing: false, stream: null });
      });

      s.on("signal", (m) => {
        if (signaling !== s) return;
        const data = m.data as any;
        // A peer whose connection to me dropped asks to renegotiate.
        if (data?.renegotiate && selfSharing && currentStream) {
          hub?.reset(m.from);
          void hub?.offer(m.from, currentStream);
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
        store.patch({ error: m.message });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          s.disconnect();
          if (signaling === s) signaling = null;
          reject(new Error(m.message));
        }
      });

      s.onConnect(() => s.joinRoom(slug, currentPassword, username));
      s.onReconnect(() => store.patch({ connection: "online" }));
      s.onDisconnect(() => store.patch({ connection: "reconnecting" }));
      s.onConnectError(() => store.patch({ connection: "reconnecting" }));
      s.connect();
    });
  }

  function startSharing(stream: MediaStream): void {
    currentStream = stream;
    selfSharing = true;
    signaling?.startSharing();
    for (const id of store.getSnapshot().peers.keys()) void hub?.offer(id, stream);
  }

  async function replaceVideoTrack(newTrack: MediaStreamTrack): Promise<void> {
    if (!hub) return;
    await hub.replaceVideoTrack(newTrack);
    if (currentStream) {
      const oldTrack = currentStream.getVideoTracks()[0];
      if (oldTrack) currentStream.removeTrack(oldTrack);
      currentStream.addTrack(newTrack);
    }
  }

  function stopSharing(): void {
    signaling?.stopSharing();
    selfSharing = false;
    currentStream = null;
    // Deliberately does not touch `hub` -- a connection to a peer who is
    // also sending *me* a stream must survive this (see this task's header
    // note). Connections are only closed at room-level boundaries.
  }

  function leaveRoom(): void {
    hub?.closeAll();
    retryScheduler.clear();
    store.clearPeers();
    hub = null;
    signaling?.disconnect();
    signaling = null;
    currentStream = null;
    currentSlug = null;
    selfSharing = false;
    store.patch({ slug: null, roomName: null, url: null, connection: "offline", isOwner: false });
  }

  function connect(password?: string, username?: string): Promise<RoomReadyInfo> {
    return joinRoom(ensureLocalRoom(), password, username);
  }

  return { ensureLocalRoom, joinRoom, connect, startSharing, stopSharing, replaceVideoTrack, leaveRoom };
}
