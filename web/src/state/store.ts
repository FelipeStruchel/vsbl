// web/src/state/store.ts
import type { ConnectionMetrics } from "../rtc.js";

export interface RemotePeer {
  isOwner: boolean;
  sharing: boolean;
  username: string;
  stream: MediaStream | null;
  state: RTCPeerConnectionState;
  metrics: ConnectionMetrics;
}

export type GateStep = "username" | "password";
export type RoomStatus = "connecting" | "online" | "reconnecting";

export interface AppState {
  entered: boolean;
  joining: boolean;
  gateStep: GateStep;
  passwordError: string | null;
  shareSetupOpen: boolean;
  /** false for the owner's automatic first-time setup gate (no "Cancelar"
   * -- there's nothing to go back to); true when opened later via the
   * "Compartilhar" button (design §4.3). */
  shareSetupCancelable: boolean;
  status: RoomStatus;
  isOwner: boolean;
  selfSharing: boolean;
  selfStream: MediaStream | null;
  username: string;
  peers: ReadonlyMap<string, RemotePeer>;
  /** Starts true: browsers autoplay muted video freely but block
   * autoplay-with-sound without a gesture -- starting muted means every
   * tile plays immediately, and the control bar's mute button is itself
   * the one gesture needed to unmute everything at once. */
  audioMuted: boolean;
  error: string | null;
}

export const DEFAULT_STATE: AppState = {
  entered: false,
  joining: false,
  gateStep: "username",
  passwordError: null,
  shareSetupOpen: false,
  shareSetupCancelable: false,
  status: "connecting",
  isOwner: false,
  selfSharing: false,
  selfStream: null,
  username: "",
  peers: new Map(),
  audioMuted: true,
  error: null,
};

const EMPTY_METRICS: ConnectionMetrics = { rttMs: null, fps: null, limitation: null };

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
      stream: entryPatch.stream !== undefined ? entryPatch.stream : (existing?.stream ?? null),
      state: entryPatch.state ?? existing?.state ?? "new",
      metrics: entryPatch.metrics ?? existing?.metrics ?? EMPTY_METRICS,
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
