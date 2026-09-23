import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { resolveClientId } from "./client-id.js";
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

function enterRoom(slug: string, initialPassword?: string): void {
  const tiles = app.querySelector<HTMLElement>("#tiles")!;
  const signaling = new Signaling(location.origin, resolveClientId());

  let selfIsHost = false;
  let hub: PeerHub | null = null;
  // Updated when the user successfully submits a password, so a later
  // auto-reconnect (onConnect fires again) re-joins with the same one.
  let currentPassword = initialPassword;
  // Remembered so "switch source" can re-request the same quality/fps
  // without asking again.
  let currentQuality: QualityPreset | null = null;
  let currentFps: number | null = null;
  // isHost per peer currently in the room (excludes self) -- enough to
  // derive "how many viewers" without any extra server support.
  const peerRoles = new Map<string, boolean>();
  // Every presenter's peer id currently in the room -- a Set, not a single
  // id, because a room can now have more than one (spec 2 §6.5: joining an
  // existing room by link grants an extra presenter). Lets a viewer's
  // empty-state message say whether *any* presenter is even there to ask,
  // and lets manual retry renegotiate with all of them, not just one.
  const hostIds = new Set<string>();
  // Viewer-only: whether a live track from the host is currently attached.
  let streaming = false;

  const updateViewerCount = (): void => {
    const otherViewers = [...peerRoles.values()].filter((isHost) => !isHost).length;
    setViewerCount(app, otherViewers + (selfIsHost ? 0 : 1));
  };

  const syncHostIds = (): void => {
    hostIds.clear();
    for (const [id, isHost] of peerRoles) {
      if (isHost) hostIds.add(id);
    }
  };

  // Viewer-only: shows an idle message whenever there's no live incoming
  // stream, distinguishing "host not in the room" from "host connected but
  // not sharing" -- and clears it the moment a track is attached. A manual
  // retry is only offered when there's actually a host id to renegotiate with.
  const updateEmptyState = (): void => {
    if (selfIsHost || streaming) {
      setEmptyState(app, null);
      return;
    }
    setEmptyState(
      app,
      hostIds.size > 0
        ? "Ninguém está transmitindo no momento. Peça para o host compartilhar a tela."
        : "O host não está conectado à sala. Assim que ele entrar, a transmissão aparece aqui automaticamente.",
      hostIds.size > 0 ? () => { for (const id of hostIds) reconnect(id); } : undefined,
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
          // "connected" -- ontrack fires (creating the tile) as soon as the
          // remote description is set, well before ICE has even started, so
          // this handler sees "connecting" for every brand-new connection.
          // Measured: treating that the same as a lost connection tore every
          // fresh peer connection down within ~1s of negotiating, before ICE
          // ever got a chance to gather srflx/relay candidates -- the tile
          // would flicker in (from ontrack) and immediately back out. Only
          // "disconnected"/"failed"/"closed" mean an established (or
          // previously-attempted) connection has actually given up.
          // Measured empirically: closing the *sender's* side of a
          // connection does NOT surface as "closed" here -- "closed" is
          // purely local to whoever called pc.close(); what a viewer
          // actually observes when the host stops sharing is ICE giving up,
          // i.e. "disconnected"/"failed".
          if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
          // Drop the stale connection and fall back to the empty-state
          // message instead of leaving a dead frame on screen, and self-heal
          // once automatically in case this is a recoverable hiccup.
          ensureTile(tiles, peerId).remove();
          hub?.close(peerId);
          streaming = false;
          updateEmptyState();
          // Keeps retrying with backoff instead of giving up after one shot
          // -- a real outage can easily outlast a single immediate retry.
          retryScheduler.lost(peerId);
        },
        onMetrics: (peerId, { rttMs, fps }) => {
          // Same rule as onState: no tile yet means nothing to update.
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          ensureTile(tiles, peerId).setMetrics(rttMs, fps);
        },
      },
    );

  const reconnect = (peerId: string): void => {
    hub?.reset(peerId);
    if (selfIsHost) {
      const s = getActiveStream();
      if (s) void hub?.offer(peerId, s);
    } else {
      signaling.signal(peerId, { renegotiate: true });
    }
  };
  const retryScheduler = new RetryScheduler(reconnect);

  // §7.2 — the browser's native "Stop sharing" ends the track without touching any
  // connectionState, so the host must close the peer connections itself; that close
  // is what makes each viewer's connectionstatechange fire.
  onCaptureEnded(() => {
    hub?.closeAll();
    retryScheduler.clear();
    stopCapture();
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

  const startSharing = async (h: PeerHub, quality: QualityPreset, fps: number) => {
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
      setStatus(app, "host — compartilhando (sem áudio do sistema)");
    }
    setSwitchSourceVisible(app, true, () => void switchSource());
    const s = getActiveStream();
    // peerRoles, not the peer list captured when the setup gate was
    // rendered -- a viewer who joined while the host was still picking
    // quality/fps would otherwise never get an offer.
    if (s) for (const id of peerRoles.keys()) void h.offer(id, s);
  };

  signaling.on("room-joined", (m) => {
    selfIsHost = m.isHost;
    // Re-entrant: a re-join must not orphan the previous hub's peer connections.
    hub?.closeAll();
    const h = makeHub(m.iceServers);
    hub = h;
    setStatus(app, m.isHost ? "host — conectado" : "viewer — conectado");

    peerRoles.clear();
    for (const p of m.peers) peerRoles.set(p.id, p.isHost);
    updateViewerCount();
    // Fresh hub, no tiles yet -- re-evaluate from scratch rather than
    // carrying over stale state from before the (re)join.
    streaming = false;
    retryScheduler.clear();
    syncHostIds();
    updateEmptyState();

    if (!m.isHost) {
      markEntered(app);
      return;
    }
    if (getActiveStream()) {
      // Already sharing (e.g. a reconnect mid-share) -- re-offer, no need to
      // ask for quality/fps again.
      markEntered(app);
      setSwitchSourceVisible(app, true, () => void switchSource());
      const s = getActiveStream()!;
      for (const p of m.peers) void h.offer(p.id, s);
      return;
    }
    // Host, not yet sharing: let them pick quality/fps before the browser's
    // capture-source picker opens. The gate stays visible for this step.
    renderHostSetup(app, { onStart: (quality, fps) => void startSharing(h, quality, fps) });
  });

  signaling.on("peer-joined", (m: PeerInfo) => {
    peerRoles.set(m.id, m.isHost);
    updateViewerCount();
    syncHostIds();
    updateEmptyState();
    const s = getActiveStream();
    if (selfIsHost && s) void hub!.offer(m.id, s);
  });

  signaling.on("signal", (m) => {
    const data = m.data as any;
    if (data?.renegotiate && selfIsHost) {
      hub!.reset(m.from);
      const s = getActiveStream();
      if (s) void hub!.offer(m.from, s);
      return;
    }
    void hub!.accept(m.from, data);
  });

  signaling.on("peer-left", (m) => {
    peerRoles.delete(m.id);
    updateViewerCount();
    hub?.close(m.id);
    retryScheduler.stop(m.id);
    ensureTile(tiles, m.id).remove();
    if (hostIds.has(m.id)) streaming = false;
    syncHostIds();
    updateEmptyState();
  });

  signaling.on("error-msg", (m) => {
    if (m.code === "password-required" || m.code === "password-incorrect") {
      renderPasswordPrompt(
        app,
        {
          onSubmit: (password) => {
            currentPassword = password;
            signaling.joinRoom(slug, password);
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
  signaling.onConnect(() => signaling.joinRoom(slug, currentPassword));
  signaling.onReconnect(() => setStatus(app, "reconectado"));
  signaling.connect();

  window.addEventListener("beforeunload", () => {
    if (selfIsHost) stopCapture();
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
  renderRoomShell(app, slug, { onEnter: () => enterRoom(slug, password) });
}

window.addEventListener("popstate", route);
route();
