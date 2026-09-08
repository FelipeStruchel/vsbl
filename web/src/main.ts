import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { Signaling } from "./signaling.js";
import { PeerHub } from "./rtc.js";
import { startCapture, getActiveStream, stopCapture } from "./host.js";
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
          void attachStream(ensureTile(tiles, peerId).video, stream);
        },
        onState: (peerId, state) => {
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

  signaling.on("room-joined", async (m) => {
    selfIsHost = m.isHost;
    hub = makeHub(m.iceServers);
    setStatus(app, m.isHost ? "host — conectado" : "viewer — conectado");
    if (m.isHost) {
      try {
        await startCapture();
      } catch {
        setStatus(app, "captura de tela negada — recarregue para tentar de novo");
        return;
      }
      const s = getActiveStream()!;
      for (const p of m.peers) void hub.offer(p.id, s);
    }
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
    tiles.querySelector(`[data-peer="${m.id}"]`)?.remove();
  });

  signaling.on("error-msg", (m) => setStatus(app, `erro: ${m.message}`));

  signaling.onConnect(() => signaling.joinRoom(slug));
  signaling.onReconnect(() => signaling.joinRoom(slug));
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
