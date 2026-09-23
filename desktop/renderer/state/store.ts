// desktop/renderer/state/store.ts
import type { ConnectionMetrics } from "../../../web/src/rtc.js";
import type { ViewerHealth } from "../lib/viewer-health.js";
export type { ViewerHealth } from "../lib/viewer-health.js";

export interface SourceInfo {
  id: string;
  name: string;
  thumbnailDataUrl: string | null;
}

export interface ViewerEntry {
  state: RTCPeerConnectionState;
  metrics: ConnectionMetrics;
  health: ViewerHealth;
}

export type Phase = "setup" | "starting" | "live" | "switching" | "stopping";
export type WindowMode = "setup" | "compact" | "expanded";
export type ConnectionState = "online" | "reconnecting" | "offline";
export type AudioState =
  | { status: "on" }
  | { status: "muted" }
  | { status: "unavailable"; reason: "capture-failed" | "no-app-selected" };

export interface AppState {
  phase: Phase;
  mode: WindowMode;
  slug: string | null;
  roomName: string | null;
  /** The shareable room URL, only set once the server has confirmed the
   * join (spec: "a locally-generated slug the server never acked isn't a
   * link worth showing") -- null in setup, non-null from "live" onward
   * until leaveRoom(). Distinct from slug/roomName, which are set as soon
   * as ensureLocalRoom() generates a slug, before any connection. */
  url: string | null;
  password: string | undefined;
  sources: SourceInfo[];
  selectedSourceId: string | null;
  excludePid: number | null;
  qualityId: string;
  fps: number;
  connection: ConnectionState;
  viewers: ReadonlyMap<string, ViewerEntry>;
  audio: AudioState;
  alwaysOnTop: boolean;
  error: string | null;
}

export const DEFAULT_STATE: AppState = {
  phase: "setup",
  mode: "setup",
  slug: null,
  roomName: null,
  url: null,
  password: undefined,
  sources: [],
  selectedSourceId: null,
  excludePid: null,
  qualityId: "1080p",
  fps: 30,
  connection: "offline",
  viewers: new Map(),
  audio: { status: "unavailable", reason: "no-app-selected" },
  alwaysOnTop: false,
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

  function updateViewer(peerId: string, entryPatch: Partial<ViewerEntry>): void {
    const existing = state.viewers.get(peerId);
    const next: ViewerEntry = {
      state: entryPatch.state ?? existing?.state ?? "new",
      metrics: entryPatch.metrics ?? existing?.metrics ?? EMPTY_METRICS,
      health: entryPatch.health ?? existing?.health ?? "connecting",
    };
    const viewers = new Map(state.viewers);
    viewers.set(peerId, next);
    patch({ viewers });
  }

  function removeViewer(peerId: string): void {
    if (!state.viewers.has(peerId)) return;
    const viewers = new Map(state.viewers);
    viewers.delete(peerId);
    patch({ viewers });
  }

  function clearViewers(): void {
    if (state.viewers.size === 0) return;
    patch({ viewers: new Map() });
  }

  return { getSnapshot, subscribe, patch, updateViewer, removeViewer, clearViewers };
}

export type Store = ReturnType<typeof createStore>;

const HEALTH_RANK: Record<ViewerHealth, number> = { good: 0, connecting: 1, weak: 2, bad: 3 };

/** The single worst health across every current viewer, or null with none
 * connected -- drives the compact panel's one-line summary (spec §5.2). */
export function worstViewerHealth(viewers: ReadonlyMap<string, ViewerEntry>): ViewerHealth | null {
  let worst: ViewerHealth | null = null;
  for (const { health } of viewers.values()) {
    if (worst === null || HEALTH_RANK[health] > HEALTH_RANK[worst]) worst = health;
  }
  return worst;
}
