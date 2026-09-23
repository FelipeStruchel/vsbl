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
   * the store, without connecting to anything -- spec §4.3: the room name
   * shows in the setup view before "Ir ao vivo" is clicked. */
  ensureLocalRoom(): string;
  /** Connects and joins an explicit slug (creating the room if it's new),
   * resolving once room-joined confirms. Rejects after JOIN_TIMEOUT_MS,
   * on error-msg, or (when expectExisting is true) if the server reports
   * the room was just created -- meaning no room with that slug existed,
   * so this wasn't really a join at all (spec 2 §6.5's join-by-link flow
   * sets this to distinguish "joined an existing room" from "typo'd a
   * link and silently created an empty one"). Exposed mainly for the
   * --verify-e2e harness (Task 21) and the "Entrar com um link" UI
   * (Task 13); the "Ir ao vivo"-from-scratch flow uses connect() below
   * instead, which never sets expectExisting (creating a room IS the
   * point there). */
  joinRoom(slug: string, password?: string, asPresenter?: boolean, expectExisting?: boolean): Promise<RoomReadyInfo>;
  /** connect() is joinRoom() under ensureLocalRoom()'s locally-generated
   * slug -- what the real "Ir ao vivo" flow (Task 19) calls. */
  connect(password?: string): Promise<RoomReadyInfo>;
  offerStreamToAllPeers(stream: MediaStream): void;
  replaceVideoTrack(track: MediaStreamTrack): Promise<void>;
  stopSharing(): void;
  leaveRoom(): void;
}

export function createSession(store: Store, clientId: string): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let selfIsHost = false;
  let currentStream: MediaStream | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  const peerRoles = new Map<string, boolean>();

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    if (currentStream) void hub?.offer(peerId, currentStream);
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
      onTrack: (peerId) => {
        // The desktop app is host-only in this change's scope; it never
        // expects an inbound media track from a viewer.
        console.warn("[rtc] unexpected inbound track from", peerId);
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().viewers.get(peerId);
        const metrics = existing?.metrics ?? { rttMs: null, fps: null, limitation: null };
        store.updateViewer(peerId, {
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
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        if (!windowVisible) return;
        const state = store.getSnapshot().viewers.get(peerId)?.state ?? "new";
        store.updateViewer(peerId, {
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

  /** peerRoles is the source of truth for who's in the room; store.viewers
   * mirrors the non-host subset of it (a peer with no RTCPeerConnection yet
   * still needs to count and show up as "connecting"). */
  function syncViewers(): void {
    for (const [id, isHost] of peerRoles) {
      if (!isHost && !store.getSnapshot().viewers.has(id)) {
        store.updateViewer(id, { state: "new", health: "connecting" });
      }
    }
    for (const id of store.getSnapshot().viewers.keys()) {
      if (!peerRoles.has(id)) store.removeViewer(id);
    }
  }

  function roomUrl(slug: string, password?: string): string {
    // Password travels in the hash fragment, not a query string -- same
    // convention as web/'s own "Criar sala" link: fragments never reach the
    // server (no access-log leak) and are stripped from Referer headers.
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

  function joinRoom(slug: string, password?: string, asPresenter = true, expectExisting = false): Promise<RoomReadyInfo> {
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
        selfIsHost = m.isHost;
        hub?.closeAll();
        retryScheduler.clear();
        store.clearViewers();
        hub = makeHub(m.iceServers);
        if (selfIsHost && currentStream) {
          for (const p of m.peers) void hub.offer(p.id, currentStream);
        }
        peerRoles.clear();
        for (const p of m.peers) peerRoles.set(p.id, p.isHost);
        syncViewers();
        store.patch({ connection: "online", url: roomUrl(slug, currentPassword) });
        if (!settled) {
          settled = true;
          clearTimeout(timeout);
          resolve({ slug, url: roomUrl(slug, currentPassword) });
        }
      });

      s.on("peer-joined", (m: PeerInfo) => {
        if (signaling !== s) return;
        peerRoles.set(m.id, m.isHost);
        syncViewers();
        if (selfIsHost && currentStream) void hub?.offer(m.id, currentStream);
      });

      s.on("signal", (m) => {
        if (signaling !== s) return;
        const data = m.data as any;
        // A viewer whose connection dropped asks to renegotiate.
        if (data?.renegotiate && selfIsHost) {
          hub?.reset(m.from);
          if (currentStream) void hub?.offer(m.from, currentStream);
          return;
        }
        void hub?.accept(m.from, data);
      });

      s.on("peer-left", (m) => {
        if (signaling !== s) return;
        peerRoles.delete(m.id);
        syncViewers();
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

      // s.joinRoom is Signaling's own wire-level "join-room" emit (web/src/
      // signaling.ts) -- an unrelated same-named method on a different
      // object from this file's own joinRoom() above.
      s.onConnect(() => s.joinRoom(slug, currentPassword, asPresenter));
      s.onReconnect(() => store.patch({ connection: "online" }));
      s.onDisconnect(() => store.patch({ connection: "reconnecting" }));
      s.onConnectError(() => store.patch({ connection: "reconnecting" }));
      s.connect();
    });
  }

  function offerStreamToAllPeers(stream: MediaStream): void {
    currentStream = stream;
    if (selfIsHost) {
      for (const id of peerRoles.keys()) void hub?.offer(id, stream);
    }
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
    hub?.closeAll();
    retryScheduler.clear();
    store.clearViewers();
    currentStream = null;
  }

  function leaveRoom(): void {
    hub?.closeAll();
    retryScheduler.clear();
    store.clearViewers();
    hub = null;
    signaling?.disconnect();
    signaling = null;
    currentStream = null;
    currentSlug = null;
    store.patch({ slug: null, roomName: null, url: null, connection: "offline" });
  }

  function connect(password?: string): Promise<RoomReadyInfo> {
    return joinRoom(ensureLocalRoom(), password);
  }

  return { ensureLocalRoom, joinRoom, connect, offerStreamToAllPeers, replaceVideoTrack, stopSharing, leaveRoom };
}
