// web/src/main.ts
import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { resolveClientId } from "./client-id.js";
import { getSavedUsername, saveUsername } from "./username.js";
import { Signaling } from "./signaling.js";
import { PeerHub, RetryScheduler } from "./rtc.js";
import { startCapture, switchVideoSource, getActiveStream, stopCapture, onCaptureEnded } from "./host.js";
import { attachStream } from "./viewer.js";
import {
  renderLanding, renderRoomShell, renderPasswordPrompt, renderHostSetup,
  markEntered, setStatus, setViewerCount, setSwitchSourceVisible, setEmptyState, ensureTile,
} from "./ui.js";
import type { IceServer, PeerInfo } from "./protocol.js";
import type { QualityPreset } from "./quality.js";

const app = document.getElementById("app")!;

function go(path: string, password?: string): void {
  // A hash fragment, not a query string: fragments are never sent to the
  // server (so they never end up in access logs) and are stripped from the
  // Referer header on any cross-origin request the page makes -- a query
  // string password would leak through both.
  const url = password ? `${path}#pwd=${encodeURIComponent(password)}` : path;
  history.pushState(null, "", url);
  route();
}

function enterRoom(slug: string, initialPassword?: string, username?: string): void {
  const tiles = app.querySelector<HTMLElement>("#tiles")!;
  const signaling = new Signaling(location.origin, resolveClientId());

  let selfIsOwner = false;
  let selfSharing = false;
  let hub: PeerHub | null = null;
  // Updated when the user successfully submits a password, so a later
  // auto-reconnect (onConnect fires again) re-joins with the same one.
  let currentPassword = initialPassword;
  // Remembered so "switch source" can re-request the same quality/fps
  // without asking again.
  let currentQuality: QualityPreset | null = null;
  let currentFps: number | null = null;
  // Every peer currently in the room, keyed by peer id -- owner/sharing/
  // username, kept in sync by room-joined/peer-joined/peer-sharing/
  // peer-stopped-sharing/peer-left. Sharing is now live and can flip at any
  // time, not just at join (spec 3 §2/§3).
  const peerInfo = new Map<string, { isOwner: boolean; sharing: boolean; username: string }>();
  // Every id currently sharing -- derived from peerInfo, kept as its own
  // Set for the same reason spec 2's hostIds was: a viewer's empty-state
  // message needs "is anyone sharing at all", and manual retry needs to
  // renegotiate with all of them, not just one.
  const sharingIds = new Set<string>();
  // Viewer-only: whether a live track from at least one sharing peer is
  // currently attached.
  let streaming = false;

  const updateViewerCount = (): void => {
    // "Espectador" here means "not currently sharing" -- with sharing now
    // dynamic, this is sourced from sharingIds, not from ownership.
    const notSharing = [...peerInfo.keys()].filter((id) => !sharingIds.has(id)).length;
    setViewerCount(app, notSharing + (selfSharing ? 0 : 1));
  };

  const syncSharingIds = (): void => {
    sharingIds.clear();
    for (const [id, info] of peerInfo) {
      if (info.sharing) sharingIds.add(id);
    }
  };

  // Viewer-only: shows an idle message whenever there's no live incoming
  // stream, distinguishing "nobody's sharing" from "nobody's here at all"
  // -- and clears it the moment a track is attached. A manual retry is only
  // offered when there's actually someone sharing to renegotiate with.
  const updateEmptyState = (): void => {
    if (selfSharing || streaming) {
      setEmptyState(app, null);
      return;
    }
    setEmptyState(
      app,
      sharingIds.size > 0
        ? "Ninguém está transmitindo no momento. Peça para alguém compartilhar a tela."
        : "Ainda ninguém está transmitindo nesta sala. Assim que alguém começar, a transmissão aparece aqui automaticamente.",
      sharingIds.size > 0 ? () => { for (const id of sharingIds) reconnect(id); } : undefined,
    );
  };

  const makeHub = (iceServers: IceServer[]) =>
    new PeerHub(
      buildRTCConfiguration(iceServers),
      (to, data) => signaling.signal(to, data),
      {
        onTrack: (peerId, stream) => {
          // The only place a tile is born: a tile means an inbound stream.
          const tile = ensureTile(tiles, peerId);
          tile.setUsername(peerInfo.get(peerId)?.username ?? "Anônimo");
          streaming = true;
          updateEmptyState();
          void attachStream(tile.video, stream).then(() => {
            // §7.4 — autoplay refused ⇒ offer the "clique para ativar o áudio" overlay.
            tile.setNeedsGesture(tile.video.dataset.needsGesture === "true");
          });
        },
        onState: (peerId, state) => {
          // Never creates a tile: no inbound stream, no tile, nothing to show.
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          if (state === "connected") {
            retryScheduler.recovered(peerId);
            streaming = true;
            updateEmptyState();
            return;
          }
          // "connecting"/"new" are ordinary, expected states on the way to
          // "connected" -- see spec 1 for why these are excluded here.
          if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
          ensureTile(tiles, peerId).remove();
          hub?.close(peerId);
          streaming = false;
          updateEmptyState();
          retryScheduler.lost(peerId);
        },
        onMetrics: (peerId, { rttMs, fps }) => {
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          ensureTile(tiles, peerId).setMetrics(rttMs, fps);
        },
      },
    );

  const reconnect = (peerId: string): void => {
    hub?.reset(peerId);
    if (selfSharing) {
      const s = getActiveStream();
      if (s) void hub?.offer(peerId, s);
    } else {
      signaling.signal(peerId, { renegotiate: true });
    }
  };
  const retryScheduler = new RetryScheduler(reconnect);

  const removeSharingTile = (peerId: string): void => {
    ensureTile(tiles, peerId).remove();
    hub?.close(peerId);
    retryScheduler.stop(peerId);
    if (sharingIds.has(peerId)) streaming = false;
  };

  // §7.2 — the browser's native "Stop sharing" ends the track without touching any
  // connectionState, so the sharer must close the peer connections itself; that close
  // is what makes each viewer's connectionstatechange fire.
  onCaptureEnded(() => {
    hub?.closeAll();
    retryScheduler.clear();
    stopCapture();
    signaling.stopSharing();
    selfSharing = false;
    setStatus(app, "compartilhamento encerrado");
    setSwitchSourceVisible(app, false);
  });

  const switchSource = async (): Promise<void> => {
    if (!hub || !currentQuality || currentFps === null) return;
    try {
      const newTrack = await switchVideoSource({
        width: currentQuality.width,
        height: currentQuality.height,
        frameRate: currentFps,
      });
      await hub.replaceVideoTrack(newTrack);
    } catch (err) {
      console.error("switchVideoSource failed:", err);
    }
  };

  const beginSharing = async (h: PeerHub, quality: QualityPreset, fps: number) => {
    markEntered(app);
    currentQuality = quality;
    currentFps = fps;
    try {
      await startCapture({ width: quality.width, height: quality.height, frameRate: fps });
    } catch (err) {
      console.error("getDisplayMedia failed:", err);
      setStatus(app, "captura de tela negada — recarregue para tentar de novo");
      return;
    }
    if (getActiveStream()!.getAudioTracks().length === 0) {
      setStatus(app, "compartilhando (sem áudio do sistema)");
    }
    setSwitchSourceVisible(app, true, () => void switchSource());
    selfSharing = true;
    signaling.startSharing();
    updateEmptyState();
    const s = getActiveStream();
    // peerInfo, not the peer list captured when the setup gate was
    // rendered -- someone who joined while the picker was still open would
    // otherwise never get an offer.
    if (s) for (const id of peerInfo.keys()) void h.offer(id, s);
  };

  signaling.on("room-joined", (m) => {
    selfIsOwner = m.isOwner;
    // Re-entrant: a re-join must not orphan the previous hub's peer connections.
    hub?.closeAll();
    const h = makeHub(m.iceServers);
    hub = h;
    setStatus(app, m.isOwner ? "dono da sala — conectado" : "conectado");

    peerInfo.clear();
    for (const p of m.peers) peerInfo.set(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
    updateViewerCount();
    // Fresh hub, no tiles yet -- re-evaluate from scratch rather than
    // carrying over stale state from before the (re)join.
    streaming = false;
    selfSharing = false;
    retryScheduler.clear();
    syncSharingIds();
    updateEmptyState();

    if (!m.isOwner) {
      markEntered(app);
      return;
    }
    if (getActiveStream()) {
      // Already sharing (e.g. a reconnect mid-share) -- re-offer and
      // re-announce, no need to ask for quality/fps again.
      markEntered(app);
      setSwitchSourceVisible(app, true, () => void switchSource());
      selfSharing = true;
      signaling.startSharing();
      updateEmptyState();
      const s = getActiveStream()!;
      for (const p of m.peers) void h.offer(p.id, s);
      return;
    }
    // Room's creator, not yet sharing: let them pick quality/fps before the
    // browser's capture-source picker opens -- same UX as always (spec 3's
    // web/ scope keeps this flow exactly as it is today, just rewired onto
    // the new start-sharing signal underneath).
    renderHostSetup(app, { onStart: (quality, fps) => void beginSharing(h, quality, fps) });
  });

  signaling.on("peer-joined", (m: PeerInfo) => {
    peerInfo.set(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
    updateViewerCount();
    syncSharingIds();
    updateEmptyState();
    const s = getActiveStream();
    if (selfSharing && s) void hub!.offer(m.id, s);
  });

  signaling.on("peer-sharing", (m) => {
    const info = peerInfo.get(m.id);
    if (info) info.sharing = true;
    syncSharingIds();
    updateEmptyState();
    // The sharer offers to everyone already in the room on their end; this
    // client just waits for that offer (via onTrack/signal) like any other
    // negotiation -- nothing to actively do here besides bookkeeping.
  });

  signaling.on("peer-stopped-sharing", (m) => {
    const info = peerInfo.get(m.id);
    if (info) info.sharing = false;
    removeSharingTile(m.id);
    syncSharingIds();
    updateEmptyState();
  });

  signaling.on("signal", (m) => {
    const data = m.data as any;
    if (data?.renegotiate && selfSharing) {
      hub!.reset(m.from);
      const s = getActiveStream();
      if (s) void hub!.offer(m.from, s);
      return;
    }
    void hub!.accept(m.from, data);
  });

  signaling.on("peer-left", (m) => {
    peerInfo.delete(m.id);
    updateViewerCount();
    removeSharingTile(m.id);
    syncSharingIds();
    updateEmptyState();
  });

  signaling.on("error-msg", (m) => {
    if (m.code === "password-required" || m.code === "password-incorrect") {
      renderPasswordPrompt(
        app,
        {
          onSubmit: (password) => {
            currentPassword = password;
            signaling.joinRoom(slug, password, username);
          },
        },
        m.code === "password-incorrect" ? "senha incorreta" : undefined,
      );
      return;
    }
    setStatus(app, `erro: ${m.message}`);
  });

  // socket.io fires BOTH "connect" and the manager's "reconnect" for one
  // reconnection — only "connect" re-joins, or the room-joined handler would run
  // twice (second capture prompt, orphaned hub).
  signaling.onConnect(() => signaling.joinRoom(slug, currentPassword, username));
  signaling.onReconnect(() => setStatus(app, "reconectado"));
  signaling.connect();

  window.addEventListener("beforeunload", () => {
    if (selfSharing) stopCapture();
    signaling.disconnect();
  });
}

function route(): void {
  const slug = parseRoom(location.pathname);
  if (!slug) {
    renderLanding(app, {
      onCreate: (password) => go(`/room/${genSlug()}`, password),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  // See go() -- password travels in the hash fragment, not the query string.
  const password = new URLSearchParams(location.hash.replace(/^#/, "")).get("pwd") ?? undefined;
  renderRoomShell(app, slug, {
    onEnter: (username) => {
      const trimmed = username.trim();
      saveUsername(trimmed);
      enterRoom(slug, password, trimmed || undefined);
    },
  });
}

window.addEventListener("popstate", route);
route();
