import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { Signaling } from "./signaling.js";
import { PeerHub } from "./rtc.js";
import { startCapture, getActiveStream, stopCapture, onCaptureEnded } from "./host.js";
import { attachStream } from "./viewer.js";
import {
  renderLanding, renderRoomShell, markEntered, setStatus, ensureTile,
} from "./ui.js";
import type { IceServer } from "./protocol.js";

const app = document.getElementById("app")!;

function go(path: string): void {
  history.pushState(null, "", path);
  route();
}

function enterRoom(slug: string): void {
  markEntered(app);
  const tiles = app.querySelector<HTMLElement>("#tiles")!;
  const signaling = new Signaling(location.origin);

  let selfIsHost = false;
  let hub: PeerHub | null = null;

  const makeHub = (iceServers: IceServer[]) =>
    new PeerHub(
      buildRTCConfiguration(iceServers),
      (to, data) => signaling.signal(to, data),
      {
        onTrack: (peerId, stream) => {
          // The only place a tile is born: a tile means an inbound stream.
          const tile = ensureTile(tiles, peerId);
          void attachStream(tile.video, stream).then(() => {
            // §7.4 — autoplay refused ⇒ offer the "clique para ativar o áudio" overlay.
            tile.setNeedsGesture(tile.video.dataset.needsGesture === "true");
          });
        },
        onState: (peerId, state) => {
          // Never creates a tile: no inbound stream, no tile, nothing to show.
          if (!tiles.querySelector<HTMLElement>(`[data-peer="${peerId}"]`)) return;
          const tile = ensureTile(tiles, peerId);
          if (state === "failed" || state === "disconnected") {
            tile.showReconnect(() => reconnect(peerId));
          } else if (state === "connected") {
            tile.clearReconnect();
          }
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

  // §7.2 — the browser's native "Stop sharing" ends the track without touching any
  // connectionState, so the host must close the peer connections itself; that close
  // is what makes each viewer's connectionstatechange fire.
  onCaptureEnded(() => {
    hub?.closeAll();
    stopCapture();
    setStatus(app, "compartilhamento encerrado");
  });

  signaling.on("room-joined", async (m) => {
    selfIsHost = m.isHost;
    // Re-entrant: a re-join must not orphan the previous hub's peer connections.
    hub?.closeAll();
    const h = makeHub(m.iceServers);
    hub = h;
    setStatus(app, m.isHost ? "host — conectado" : "viewer — conectado");
    if (!m.isHost) return;
    if (!getActiveStream()) {
      try {
        await startCapture();
      } catch {
        setStatus(app, "captura de tela negada — recarregue para tentar de novo");
        return;
      }
    }
    const s = getActiveStream();
    if (s) for (const p of m.peers) void h.offer(p.id, s);
  });

  signaling.on("peer-joined", (m) => {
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
    hub?.close(m.id);
    ensureTile(tiles, m.id).remove();
  });

  signaling.on("error-msg", (m) => setStatus(app, `erro: ${m.message}`));

  // socket.io fires BOTH "connect" and the manager's "reconnect" for one
  // reconnection — only "connect" re-joins, or the room-joined handler would run
  // twice (second capture prompt, orphaned hub).
  signaling.onConnect(() => signaling.joinRoom(slug));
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
      onCreate: () => go(`/room/${genSlug()}`),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  renderRoomShell(app, slug, { onEnter: () => enterRoom(slug) });
}

window.addEventListener("popstate", route);
route();
