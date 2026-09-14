// Section 6: reuse of the existing web/ signaling + WebRTC layer, unmodified,
// for the desktop host. None of these three modules touch the DOM (design.md
// context) so they load in the Electron renderer exactly as they do in the
// browser build.
import { Signaling } from "../../web/src/signaling.js";
import { PeerHub } from "../../web/src/rtc.js";
import { genSlug, buildRTCConfiguration } from "../../web/src/ice.js";
import type { IceServer, PeerInfo } from "../../web/src/protocol.js";
import {
  QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset,
} from "../../web/src/quality.js";

// The real deployed vsbl site (see DEPLOY.md) -- Caddy serves the web app and
// proxies /socket.io on the same origin, so one URL covers both signaling and
// the shareable viewer link.
const SIGNALING_URL = "https://vmi3248034.contaboserver.net";
const ROOM_BASE_URL = "https://vmi3248034.contaboserver.net";

let signaling: Signaling | null = null;
let hub: PeerHub | null = null;
let selfIsHost = false;
let currentStream: MediaStream | null = null;
let currentRoomSlug: string | null = null;
let currentPassword: string | undefined;
// isHost per peer currently in the room (excludes self) -- same technique as
// web/src/main.ts, enough to derive "how many viewers" with no extra server
// support.
const peerRoles = new Map<string, boolean>();

type RoomReadyInfo = { slug: string; url: string };
const roomReadyCallbacks: Array<(info: RoomReadyInfo) => void> = [];
const viewerCountCallbacks: Array<(count: number) => void> = [];

function onRoomReady(cb: (info: RoomReadyInfo) => void): void {
  roomReadyCallbacks.push(cb);
}

function onViewerCountChange(cb: (count: number) => void): void {
  viewerCountCallbacks.push(cb);
}

function updateViewerCount(): void {
  const otherViewers = [...peerRoles.values()].filter((isHost) => !isHost).length;
  const count = otherViewers + (selfIsHost ? 0 : 1);
  for (const cb of viewerCountCallbacks) cb(count);
}

function makeHub(iceServers: IceServer[]): PeerHub {
  return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
    onTrack: (peerId) => {
      // The desktop app is host-only in this change's scope; it never
      // expects an inbound media track from a viewer.
      console.warn("[rtc] unexpected inbound track from", peerId);
    },
    onState: (peerId, state) => {
      console.log("[rtc] peer", peerId, state);
    },
  });
}

/** Joins (and, if the slug is unused, creates) a room. Exposed with an
 * explicit slug for test harnesses; the real UI goes through createRoom()
 * below, which always creates a fresh one -- this app is host-only, so it
 * never needs to join an existing room by slug. */
function joinRoom(slug: string, password?: string): void {
  currentRoomSlug = slug;
  currentPassword = password;
  signaling = new Signaling(SIGNALING_URL);

  signaling.on("room-joined", (m) => {
    selfIsHost = m.isHost;
    hub?.closeAll();
    hub = makeHub(m.iceServers);
    console.log("[rtc] room-joined", JSON.stringify({ isHost: m.isHost, peers: m.peers }));
    if (selfIsHost && currentStream) {
      for (const p of m.peers) void hub.offer(p.id, currentStream);
    }

    peerRoles.clear();
    for (const p of m.peers) peerRoles.set(p.id, p.isHost);
    updateViewerCount();

    // Only announce the link once the server has actually confirmed the
    // room join -- a locally-generated slug the server never acked isn't a
    // link worth showing the host to send anyone. The password (if any) is
    // embedded as a #pwd= hash fragment, same convention as web/'s own
    // "Criar sala" link: fragments never reach the server (no access-log
    // leak) and are stripped from Referer headers, unlike a query string.
    const url = currentPassword
      ? `${ROOM_BASE_URL}/room/${slug}#pwd=${encodeURIComponent(currentPassword)}`
      : `${ROOM_BASE_URL}/room/${slug}`;
    for (const cb of roomReadyCallbacks) cb({ slug, url });
  });

  signaling.on("peer-joined", (m: PeerInfo) => {
    peerRoles.set(m.id, m.isHost);
    updateViewerCount();
    if (selfIsHost && currentStream) void hub?.offer(m.id, currentStream);
  });

  signaling.on("signal", (m) => {
    void hub?.accept(m.from, m.data);
  });

  signaling.on("peer-left", (m) => {
    peerRoles.delete(m.id);
    updateViewerCount();
    hub?.close(m.id);
  });

  signaling.on("error-msg", (m) => {
    // This app only ever joins rooms it creates itself (a freshly random
    // slug), so a password-required/incorrect error here would mean an
    // astronomically unlikely slug collision, not a real user-facing flow
    // worth a retry UI -- logging is enough.
    console.error("[rtc] error", m.code, m.message);
  });

  signaling.onConnect(() => signaling!.joinRoom(slug, currentPassword));
  signaling.onReconnect(() => console.log("[rtc] reconnected"));
  signaling.connect();
}

/** Real UI entry point: always creates a fresh room, optionally
 * password-protected. Password can only be set here, at creation -- not
 * changed afterward. */
function createRoom(password?: string): void {
  joinRoom(genSlug(), password);
}

/** Section 5's combined MediaStream, offered to every peer exactly as
 * web/src/main.ts's host flow does (offer on room-joined for existing peers,
 * offer on peer-joined for new ones -- see the room-joined/peer-joined
 * handlers above). */
function offerStreamToAllPeers(stream: MediaStream): void {
  currentStream = stream;
}

/** Swaps the video track on every connected peer without renegotiating (see
 * PeerHub.replaceVideoTrack) -- used when the host picks a different
 * source mid-share. Also updates currentStream so a later peer-joined still
 * offers the right track. */
async function replaceVideoTrack(newTrack: MediaStreamTrack): Promise<void> {
  if (!hub) return;
  await hub.replaceVideoTrack(newTrack);
  if (currentStream) {
    const oldTrack = currentStream.getVideoTracks()[0];
    if (oldTrack) currentStream.removeTrack(oldTrack);
    currentStream.addTrack(newTrack);
  }
}

function leaveRoom(): void {
  hub?.closeAll();
  hub = null;
  signaling?.disconnect();
  signaling = null;
  currentStream = null;
  currentRoomSlug = null;
}

(window as unknown as { __vsblRtc: unknown }).__vsblRtc = {
  joinRoom,
  createRoom,
  offerStreamToAllPeers,
  replaceVideoTrack,
  leaveRoom,
  onRoomReady,
  onViewerCountChange,
};

// Quality/fps presets, exposed for the plain-JS picker UI (renderer.js) to
// render selects from -- same data web/'s own host-setup panel uses.
(window as unknown as { __vsblQuality: unknown }).__vsblQuality = {
  QUALITY_PRESETS,
  DEFAULT_QUALITY_ID,
  FPS_OPTIONS,
  DEFAULT_FPS,
  findQualityPreset,
};
