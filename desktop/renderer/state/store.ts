// desktop/renderer/state/store.ts
import type { ConnectionMetrics } from "../../../web/src/rtc.js";
import type { ViewerHealth } from "../lib/viewer-health.js";
export type { ViewerHealth } from "../lib/viewer-health.js";

export interface SourceInfo {
  id: string;
  name: string;
  thumbnailDataUrl: string | null;
}

/** One entry per other peer currently in the room. WebRTC is bidirectional
 * on a single RTCPeerConnection per pair, so "how good is my connection to
 * them" (state/metrics/health) and "what are they sending me" (sharing/
 * stream) are two aspects of the same relationship, not two separate ones
 * -- spec 3's design deliberately unifies what used to be a host-only
 * `ViewerEntry` with the new "peer I might be receiving from" concept. */
export interface RemotePeer {
  isOwner: boolean;
  sharing: boolean;
  username: string;
  state: RTCPeerConnectionState;
  metrics: ConnectionMetrics;
  health: ViewerHealth;
  stream: MediaStream | null;
}

/** Presence in the room and my own sharing are independent now (spec 3
 * §6.1) -- entering a room no longer implies, or requires, sharing. */
export type RoomPhase = "not-in-room" | "joining" | "in-room";
export type SharingPhase = "idle" | "starting" | "sharing" | "switching" | "stopping";
export type WindowMode = "setup" | "compact" | "expanded";
export type ConnectionState = "online" | "reconnecting" | "offline";
export type AudioState =
  | { status: "on" }
  | { status: "muted" }
  | { status: "unavailable"; reason: "capture-failed" | "no-app-selected" };

export interface AppState {
  roomPhase: RoomPhase;
  sharingPhase: SharingPhase;
  mode: WindowMode;
  slug: string | null;
  roomName: string | null;
  /** The shareable room URL, only set once the server has confirmed the
   * join -- null before that, non-null from "in-room" onward until
   * leaveRoom(). */
  url: string | null;
  password: string | undefined;
  isOwner: boolean;
  /** Editable every time before joining (spec 3 §5) -- pre-filled from the
   * session's saved value at boot (Task 9's main.tsx), never silently
   * reused without the chance to change it. */
  username: string;
  sources: SourceInfo[];
  selectedSourceId: string | null;
  excludePid: number | null;
  qualityId: string;
  fps: number;
  connection: ConnectionState;
  peers: ReadonlyMap<string, RemotePeer>;
  audio: AudioState;
  alwaysOnTop: boolean;
  error: string | null;
  /** Set once electron-updater finishes a silent background download --
   * shows the small install-now icon. Never reset back to false; the app
   * quits/relaunches (install-now) or restarts on next normal quit either
   * way, so there's no later moment where "false" would be correct again. */
  updateReady: boolean;
}

export const DEFAULT_STATE: AppState = {
  roomPhase: "not-in-room",
  sharingPhase: "idle",
  mode: "setup",
  slug: null,
  roomName: null,
  url: null,
  password: undefined,
  isOwner: false,
  username: "",
  sources: [],
  selectedSourceId: null,
  excludePid: null,
  qualityId: "1080p",
  fps: 30,
  connection: "offline",
  peers: new Map(),
  audio: { status: "unavailable", reason: "no-app-selected" },
  alwaysOnTop: false,
  error: null,
  updateReady: false,
};

const EMPTY_METRICS: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };
const EMPTY_PEER: Omit<RemotePeer, "isOwner" | "sharing" | "username"> = {
  state: "new",
  metrics: EMPTY_METRICS,
  health: "connecting",
  stream: null,
};

type Listener = () => void;

export function createStore(initial: AppState = DEFAULT_STATE) {
  let state = initial;
  const listeners = new Set<Listener>();

  function getSnapshot(): AppState {
    return state;
  }

  function subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function notify(): void {
    for (const listener of listeners) listener();
  }

  function patch(update: Partial<AppState>): void {
    state = { ...state, ...update };
    notify();
  }

  function updatePeer(peerId: string, entryPatch: Partial<RemotePeer>): void {
    const existing = state.peers.get(peerId);
    const next: RemotePeer = {
      isOwner: entryPatch.isOwner ?? existing?.isOwner ?? false,
      sharing: entryPatch.sharing ?? existing?.sharing ?? false,
      username: entryPatch.username ?? existing?.username ?? "Anônimo",
      state: entryPatch.state ?? existing?.state ?? EMPTY_PEER.state,
      metrics: entryPatch.metrics ?? existing?.metrics ?? EMPTY_PEER.metrics,
      health: entryPatch.health ?? existing?.health ?? EMPTY_PEER.health,
      stream: entryPatch.stream !== undefined ? entryPatch.stream : (existing?.stream ?? null),
    };
    const peers = new Map(state.peers);
    peers.set(peerId, next);
    patch({ peers });
  }

  function removePeer(peerId: string): void {
    if (!state.peers.has(peerId)) return;
    const peers = new Map(state.peers);
    peers.delete(peerId);
    patch({ peers });
  }

  function clearPeers(): void {
    if (state.peers.size === 0) return;
    patch({ peers: new Map() });
  }

  return { getSnapshot, subscribe, patch, updatePeer, removePeer, clearPeers };
}

export type Store = ReturnType<typeof createStore>;

const HEALTH_RANK: Record<ViewerHealth, number> = { good: 0, connecting: 1, weak: 2, bad: 3 };

/** The single worst health across every current peer, or null with none
 * connected -- drives the compact panel's one-line summary. */
export function worstPeerHealth(peers: ReadonlyMap<string, RemotePeer>): ViewerHealth | null {
  let worst: ViewerHealth | null = null;
  for (const { health } of peers.values()) {
    if (worst === null || HEALTH_RANK[health] > HEALTH_RANK[worst]) worst = health;
  }
  return worst;
}
