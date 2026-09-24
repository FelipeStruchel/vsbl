# Restyle do `web/` (React + Identidade Visual + Responsivo) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Migrate `web/` from vanilla TypeScript/manual DOM to React 19, give it the brand
identity the desktop app already has (tokens, Rubik, room colors, tally light), redesign
the live room as a full-screen grid with a floating control bar, make the whole thing
genuinely responsive (mobile is viewer-only by design), and add the one piece spec 3
deliberately deferred: a "Compartilhar" button so a viewer can become a presenter without
ever having gone through the "criar sala" flow.

**Architecture:** New `web/src/app/`, `web/src/state/`, `web/src/services/`, and
`web/src/views/` directories host the React layer. The five modules the desktop app also
imports by relative path (`signaling.ts`, `rtc.ts`, `ice.ts`, `protocol.ts`, `quality.ts`,
`brand/*`) are untouched. `ui.ts`, `main.ts`, and `styles.css` — nothing outside `web/`
imports these — are deleted and replaced. State is a hand-rolled `createStore`/`subscribe`
pub-sub, the same shape `desktop/renderer/state/store.ts` already uses; `services/session.ts`
plays the same role as `desktop/renderer/services/session.ts` (owns `Signaling`/`PeerHub`
and translates their events into store patches), adapted for the browser (it also owns
capture directly via `host.ts`, since web has no separate Electron-IPC capture layer to
split out).

**Tech Stack:** React 19, Vite 8 (with `@vitejs/plugin-react` — desktop uses esbuild, that
split between subprojects is already the repo's convention, not something to unify),
Vitest 4 + `@testing-library/react` + `@testing-library/jest-dom` + jsdom.

**Spec:** `docs/superpowers/specs/2026-09-23-web-frontend-restyle-design.md`

## Global Constraints

- React 19 (`^19.3.0`, matching `desktop/package.json`) — no other UI framework.
- Vite stays the build tool — do not introduce esbuild into `web/`.
- No external state-management library (no Redux, no Zustand) — a hand-rolled store,
  matching `desktop/renderer/state/store.ts`'s shape.
- `web/src/signaling.ts`, `rtc.ts`, `ice.ts`, `protocol.ts`, `quality.ts`, `brand/*` keep
  their current public API unchanged — desktop imports these by relative path and must
  keep building without modification.
- Mobile/desktop breakpoint is exactly `640px` (`(max-width: 639px)` = mobile).
- Mobile is viewer-only **by design, permanently** — no UI path anywhere may reach the
  quality/fps gate or a "Compartilhar" control below the breakpoint.
- Vitest + `@testing-library/react` + `@testing-library/jest-dom`, environment `jsdom`,
  `afterEach(cleanup)` explicit in `test/setup.ts` (this project does not turn on vitest's
  `test.globals`) — matches `desktop/test/setup.ts` exactly.
- `web/vitest.config.ts` currently runs `environment: "node"`; this plan changes it to
  `"jsdom"` project-wide — every existing test in `web/test/` must still pass after that
  change (verified in Task 1).

## Review Focus

1. The full "criar sala" happy path (create → automatic quality/fps gate → a real
   `getDisplayMedia` prompt accepted → your own tile appears in the grid) must work
   end-to-end in a real browser. Every piece is unit- or mock-tested individually, but
   nothing exercises the real permission prompt or the DOM update once it resolves —
   pinned as the first item in Task 13's manual checklist.
2. The `640px` breakpoint must actually hide/show "Criar sala"/"Compartilhar" at the right
   width on a **real** window resize, and must not "stick" to whatever width the page
   first loaded at — `useIsMobile`'s unit tests only fire a mocked `matchMedia` listener,
   never a real resize. Pinned in Task 13.
3. A peer's tile must disappear promptly when their `RTCPeerConnection` genuinely drops —
   not just on an explicit `peer-stopped-sharing`/`peer-left` message. This is driven by
   `PeerHub`'s `onState` callback inside `services/session.ts`, and Task 3's tests mock
   only `Signaling`, not `PeerHub` — this exact path has no automated coverage. Pinned in
   Task 13 (kill a presenter's network mid-share, confirm the tile clears).
4. "Trocar fonte" mid-share must swap every connected viewer's video with no visible drop
   or reconnect (`RTCRtpSender.replaceTrack`, not a renegotiation) — same `PeerHub`
   boundary as #3, same gap. Pinned in Task 13 (test with 2+ viewers watching).
5. "Abrir no app" (`vsbl://` deep link) must not break page load in a real browser that
   doesn't have the app installed — only in jsdom's synthetic environment is a
   `try`/`catch` around the navigation attempt what keeps tests green; a real
   unsupported-scheme navigation attempt behaves differently browser to browser. Pinned in
   Task 13 (test on a machine without vsbl installed).

---

## Task 1: Bootstrap React 19 + Vite tooling, minimal app shell renders

**Files:**
- Modify: `web/package.json`, `web/tsconfig.json`, `web/vite.config.ts`,
  `web/vitest.config.ts`, `web/index.html`
- Create: `web/src/app.css`, `web/src/app/App.tsx`, `web/src/main.tsx`,
  `web/test/setup.ts`, `web/test/helpers/matchMedia.ts`
- Delete: `web/src/ui.ts`, `web/src/main.ts`, `web/src/styles.css`

**Interfaces:**
- Produces: `mockMatchMedia(matches: boolean): { set(matches: boolean): void }` in
  `web/test/helpers/matchMedia.ts`, used by every later test that touches `useIsMobile`.
  `web/test/setup.ts` installs a default (non-mobile) `window.matchMedia` stub globally,
  so tests that don't care about breakpoint behavior need no extra setup.

- [ ] **Step 1: Update `web/package.json`**

```json
{
  "name": "vsbl-web",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "@fontsource/rubik": "^5.3.0",
    "react": "^19.3.0",
    "react-dom": "^19.3.0",
    "socket.io-client": "^4.8.3"
  },
  "devDependencies": {
    "@testing-library/jest-dom": "^7.0.1",
    "@testing-library/react": "^16.3.3",
    "@types/react": "^19.3.0",
    "@types/react-dom": "^19.3.0",
    "@vitejs/plugin-react": "^5.2.0",
    "jsdom": "^29.1.1",
    "typescript": "^7.0.2",
    "vite": "^8.2.2",
    "vitest": "^4.1.11"
  }
}
```

- [ ] **Step 2: Install**

Run: `cd web && npm install`
Expected: lockfile updates, no errors. If `node_modules/.bin/*` comes back without `+x`
(documented project quirk), `chmod +x web/node_modules/.bin/*` before running anything
from it.

- [ ] **Step 3: Add JSX to `web/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "jsx": "react-jsx",
    "skipLibCheck": true,
    "lib": ["es2022", "dom", "dom.iterable"],
    "types": ["vite/client"],
    "noEmit": true
  },
  "include": ["src", "test"]
}
```

- [ ] **Step 4: Add the React plugin to `web/vite.config.ts`**

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { "/socket.io": { target: "http://localhost:8080", ws: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
```

- [ ] **Step 5: Switch `web/vitest.config.ts` to jsdom**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/setup.ts"],
  },
  esbuild: { jsx: "automatic" },
});
```

- [ ] **Step 6: Create `web/test/setup.ts`**

```ts
import "@testing-library/jest-dom/vitest";
import { afterEach } from "vitest";
import { cleanup } from "@testing-library/react";

// @testing-library/react's auto-cleanup only registers when it finds a
// global `afterEach` (see its dist/index.js); this project doesn't turn on
// vitest's `test.globals`, so wire it up explicitly -- mirrors
// desktop/test/setup.ts exactly.
afterEach(() => {
  cleanup();
});

// jsdom doesn't implement real media playback -- HTMLMediaElement.play()
// throws "Not implemented" by default, which would make every <video>-
// rendering component test noisy (viewer.ts's attachStream() already
// catches the rejection, but the jsdom console warning is still ugly).
window.HTMLMediaElement.prototype.play = () => Promise.resolve();
window.HTMLMediaElement.prototype.pause = () => {};

// jsdom doesn't implement the Fullscreen API either -- stub it so
// LiveRoom's fullscreen toggle doesn't throw if a test ever clicks it.
if (!Element.prototype.requestFullscreen) {
  Element.prototype.requestFullscreen = () => Promise.resolve();
}
if (!document.exitFullscreen) {
  document.exitFullscreen = () => Promise.resolve();
}

// Default matchMedia stub (desktop width, i.e. not mobile) so any test that
// renders something using useIsMobile() without caring about the
// breakpoint doesn't crash on window.matchMedia being undefined. Tests
// that DO care call mockMatchMedia() from test/helpers/matchMedia.ts,
// which replaces this with a controllable version.
if (!window.matchMedia) {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
}

// This Node runtime's own native, experimental `localStorage` global
// activates without a configured backing file ("--localstorage-file was
// provided without a valid path"), which shadows jsdom's Storage
// implementation entirely -- both the bare `localStorage` identifier and
// `window.localStorage` end up with no working methods at all (confirmed:
// `typeof window.localStorage.getItem` is `undefined`, not a thrown
// SecurityError). Any component that reads/writes localStorage --
// `username.ts`, `client-id.ts`, and anything that calls them, like
// `Room.tsx`'s saved-username effect -- needs a real, working
// implementation. Install one globally, the same shape
// `test/client-id.test.ts` already installs locally for itself.
class FakeStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number { return this.data.size; }
  getItem(key: string): string | null { return this.data.get(key) ?? null; }
  setItem(key: string, value: string): void { this.data.set(key, String(value)); }
  removeItem(key: string): void { this.data.delete(key); }
  clear(): void { this.data.clear(); }
  key(index: number): string | null { return [...this.data.keys()][index] ?? null; }
}
const fakeStorage = new FakeStorage();
(globalThis as unknown as { localStorage: Storage }).localStorage = fakeStorage;
(window as unknown as { localStorage: Storage }).localStorage = fakeStorage;

afterEach(() => {
  fakeStorage.clear();
});
```

- [ ] **Step 7: Create `web/test/helpers/matchMedia.ts`**

```ts
import { vi } from "vitest";

export interface MatchMediaController {
  set(matches: boolean): void;
}

/** Installs a controllable window.matchMedia -- every query gets the same
 * `matches` value, which is all useIsMobile() ever needs (it only queries
 * one media string). Call `.set()` inside `act()` to simulate a resize. */
export function mockMatchMedia(initialMatches: boolean): MatchMediaController {
  let matches = initialMatches;
  const listeners = new Set<() => void>();
  const mql = {
    get matches() { return matches; },
    media: "",
    addEventListener: (_event: string, cb: () => void) => { listeners.add(cb); },
    removeEventListener: (_event: string, cb: () => void) => { listeners.delete(cb); },
  };
  window.matchMedia = vi.fn().mockReturnValue(mql) as unknown as typeof window.matchMedia;
  return {
    set(next: boolean) {
      matches = next;
      for (const cb of listeners) cb();
    },
  };
}
```

- [ ] **Step 8: Create `web/src/app.css`**

```css
/* web/src/app.css */
@import "./brand/tokens.css";

* { box-sizing: border-box; margin: 0; padding: 0; }
html, body, #app { height: 100%; }
body {
  background: var(--base);
  color: var(--text);
  font-family: var(--font-body);
}

button {
  font: inherit;
  color: var(--text);
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-btn);
  padding: 8px 14px;
  cursor: pointer;
}
button:hover { border-color: var(--accent); }
button:disabled { opacity: .5; cursor: not-allowed; }

input, select {
  font: inherit;
  color: var(--text);
  background: var(--base);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 7px 10px;
}
input:focus, select:focus, button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}

label { display: flex; flex-direction: column; gap: 4px; font-size: .85rem; color: var(--muted); }
```

- [ ] **Step 9: Create a placeholder `web/src/app/App.tsx`**

Disposable scaffolding — replaced wholesale by Task 12, not extended incrementally.

```tsx
// web/src/app/App.tsx
import type { JSX } from "react";

export function App(): JSX.Element {
  return <h1>vsbl</h1>;
}
```

- [ ] **Step 10: Create `web/src/main.tsx`**

Disposable scaffolding too — replaced wholesale by Task 12.

```tsx
// web/src/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./app/App.js";

const root = document.getElementById("app");
if (!root) throw new Error("#app not found");
createRoot(root).render(<App />);
```

- [ ] **Step 11: Update `web/index.html`**

```html
<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>vsbl — compartilhamento de tela P2P</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml" />
    <link rel="icon" href="/favicon.ico" sizes="48x48" />
    <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
  </head>
  <body>
    <main id="app"></main>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
```

- [ ] **Step 12: Delete the files this migration replaces**

```bash
rm web/src/ui.ts web/src/main.ts web/src/styles.css
```

- [ ] **Step 13: Run the existing suite under jsdom**

Run: `cd web && npm test`
Expected: every existing test in `web/test/` (`username`, `room-identity`, `client-id`,
`ice`, `retry-scheduler`) still passes under `environment: "jsdom"`. If any fails because
it relied on `environment: "node"` specifics, fix the test, not the environment — jsdom is
a Global Constraint for this plan.

- [ ] **Step 14: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 15: Build**

Run: `cd web && npm run build`
Expected: `dist/` is produced with no errors or warnings.

- [ ] **Step 16: Commit**

```bash
git add web/package.json web/package-lock.json web/tsconfig.json web/vite.config.ts \
  web/vitest.config.ts web/index.html web/src/app.css web/src/app/App.tsx \
  web/src/main.tsx web/test/setup.ts web/test/helpers/matchMedia.ts
git add web/src/ui.ts web/src/main.ts web/src/styles.css  # stages the deletions
git commit -m "feat(web): bootstrap React 19 + Vite tooling for the restyle"
```

---

## Task 2: `state/store.ts` + `useAppState`

**Files:**
- Create: `web/src/state/store.ts`, `web/src/state/useAppState.ts`
- Test: `web/test/store.test.ts`

**Interfaces:**
- Consumes: `ConnectionMetrics` from `../rtc.js` (unchanged, already exists).
- Produces: `RemotePeer`, `GateStep`, `RoomStatus`, `AppState`, `DEFAULT_STATE`, `Store`,
  `createStore(initial?: AppState): Store`. Every later task imports `Store`/`AppState`/
  `RemotePeer` from this file.

- [ ] **Step 1: Write the failing test**

```ts
// web/test/store.test.ts
import { describe, it, expect, vi } from "vitest";
import { createStore, DEFAULT_STATE } from "../src/state/store.js";

describe("createStore", () => {
  it("starts from DEFAULT_STATE", () => {
    const store = createStore();
    expect(store.getSnapshot()).toEqual(DEFAULT_STATE);
  });

  it("defaults audioMuted to true -- autoplay-with-sound is blocked by browsers without a gesture", () => {
    expect(DEFAULT_STATE.audioMuted).toBe(true);
  });

  it("patch() replaces only the given fields and notifies subscribers", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.patch({ entered: true, isOwner: true });
    expect(store.getSnapshot().entered).toBe(true);
    expect(store.getSnapshot().isOwner).toBe(true);
    expect(store.getSnapshot().username).toBe(DEFAULT_STATE.username);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("patch() produces a new snapshot reference each time", () => {
    const store = createStore();
    const before = store.getSnapshot();
    store.patch({ entered: true });
    expect(store.getSnapshot()).not.toBe(before);
  });

  it("unsubscribe stops further notifications", () => {
    const store = createStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.patch({ entered: true });
    expect(listener).not.toHaveBeenCalled();
  });

  it("updatePeer() adds a new peer with sensible defaults for omitted fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: true, username: "Ana" });
    expect(store.getSnapshot().peers.get("peer-1")).toEqual({
      isOwner: true,
      sharing: false,
      username: "Ana",
      stream: null,
      state: "new",
      metrics: { rttMs: null, fps: null, limitation: null },
    });
  });

  it("updatePeer() merges into an existing entry without dropping other fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: false, username: "Bruno" });
    store.updatePeer("peer-1", { sharing: true });
    const entry = store.getSnapshot().peers.get("peer-1")!;
    expect(entry.username).toBe("Bruno");
    expect(entry.sharing).toBe(true);
  });

  it("updatePeer() treats an explicit null stream as clearing it, not falling back to the old one", () => {
    const store = createStore();
    store.updatePeer("peer-1", { stream: {} as MediaStream });
    store.updatePeer("peer-1", { stream: null });
    expect(store.getSnapshot().peers.get("peer-1")!.stream).toBeNull();
  });

  it("removePeer() drops the entry and is a no-op when absent", () => {
    const store = createStore();
    store.updatePeer("peer-1", {});
    store.removePeer("peer-1");
    expect(store.getSnapshot().peers.has("peer-1")).toBe(false);
    expect(() => store.removePeer("ghost")).not.toThrow();
  });

  it("clearPeers() empties the map", () => {
    const store = createStore();
    store.updatePeer("peer-1", {});
    store.updatePeer("peer-2", {});
    store.clearPeers();
    expect(store.getSnapshot().peers.size).toBe(0);
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `cd web && npx vitest run test/store.test.ts`
Expected: FAIL — `Cannot find module '../src/state/store.js'`.

- [ ] **Step 3: Implement `web/src/state/store.ts`**

```ts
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
```

- [ ] **Step 4: Run it to confirm it passes**

Run: `cd web && npx vitest run test/store.test.ts`
Expected: PASS, all 10 tests.

- [ ] **Step 5: Create `web/src/state/useAppState.ts`**

No dedicated test — a one-line wrapper, exercised transitively by every component test
from Task 6 onward (mirrors `desktop/renderer/state/useAppState.ts`, which also has none).

```ts
// web/src/state/useAppState.ts
import { useSyncExternalStore } from "react";
import type { Store, AppState } from "./store.js";

export function useAppState(store: Store): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/state/store.ts web/src/state/useAppState.ts web/test/store.test.ts
git commit -m "feat(web): add state/store.ts -- hand-rolled pub-sub, same shape as desktop's"
```

---

## Task 3: `services/session.ts`

**Files:**
- Create: `web/src/services/session.ts`
- Test: `web/test/session.test.ts`

**Interfaces:**
- Consumes: `Signaling` from `../signaling.js`; `PeerHub`, `RetryScheduler` from
  `../rtc.js`; `buildRTCConfiguration` from `../ice.js`; `startCapture`,
  `switchVideoSource`, `getActiveStream`, `stopCapture`, `onCaptureEnded` from
  `../host.js`; `IceServer`, `PeerInfo` from `../protocol.js`; `QualityPreset` from
  `../quality.js`; `Store` from `../state/store.js` (Task 2).
- Produces: `SessionApi` — `joinRoom(slug, password?, username?): void`,
  `retryWithPassword(password: string): void`,
  `startSharing(quality: QualityPreset, fps: number): Promise<void>`,
  `stopSharing(): void`, `switchSource(): Promise<void>`, `disconnect(): void`, and
  `createSession(store: Store, clientId: string): SessionApi`. Every later task that
  touches the network imports `SessionApi`/`createSession` from here.

This module has no session-vs-fake-socket precedent to fully match — see spec §7: neither
`main.ts` today nor desktop's `services/session.ts` unit-test the real `Signaling`/
`PeerHub`/socket stack, but `Signaling` is a plain exported class, so its *construction*
can be mocked to drive the orchestration logic (which handler does what) without a real
socket. `PeerHub`'s internals stay unmocked — those paths are Review Focus items #3/#4,
verified manually in Task 13.

- [ ] **Step 1: Write the failing tests**

```ts
// web/test/session.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStore } from "../src/state/store.js";

// (...args: any[]) rather than (m: any) so zero-arg callbacks
// (onConnect/onReconnect) can be invoked below without a strict-mode arity
// mismatch -- Signaling's real onConnect/onReconnect take no payload.
const handlers: Record<string, (...args: any[]) => void> = {};
const signalingInstance = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  on: vi.fn((event: string, cb: (m: any) => void) => { handlers[event] = cb; }),
  onConnect: vi.fn((cb: () => void) => { handlers["__connect"] = cb; }),
  onReconnect: vi.fn((cb: () => void) => { handlers["__reconnect"] = cb; }),
  onDisconnect: vi.fn((cb: (r: string) => void) => { handlers["__disconnect"] = cb; }),
  onConnectError: vi.fn((cb: () => void) => { handlers["__connectError"] = cb; }),
  joinRoom: vi.fn(),
  startSharing: vi.fn(),
  stopSharing: vi.fn(),
  signal: vi.fn(),
};

vi.mock("../src/signaling.js", () => ({
  // Must be a real `function`, not an arrow function: Vitest 4's mock
  // constructor path uses Reflect.construct(implementation, ...), and arrow
  // functions have no [[Construct]] -- an arrow here throws "is not a
  // constructor" on every `new Signaling(...)` (@vitest/spy/dist/index.js).
  Signaling: vi.fn().mockImplementation(function () {
    return signalingInstance;
  }),
}));

vi.mock("../src/host.js", () => ({
  startCapture: vi.fn().mockResolvedValue({
    getVideoTracks: () => [{}],
    getAudioTracks: () => [],
  }),
  switchVideoSource: vi.fn(),
  getActiveStream: vi.fn(() => null),
  stopCapture: vi.fn(),
  onCaptureEnded: vi.fn(),
}));

import { createSession } from "../src/services/session.js";
import * as host from "../src/host.js";

// jsdom implements no WebRTC APIs at all (no global RTCPeerConnection) --
// PeerHub is deliberately left unmocked in this suite (its internals are
// Review Focus items #3/#4, verified manually against a real browser in
// Task 13), so the "already sharing" reconnect test below drives a real
// PeerHub into a real RTCPeerConnection via room-joined's re-offer branch.
// This stub is just enough surface for PeerHub.offer() to resolve instead
// of throwing inside a fire-and-forget call (which would otherwise surface
// as an unhandled rejection and fail the whole run) -- it asserts nothing
// about connection behavior.
class FakeRTCPeerConnection {
  onicecandidate: ((e: any) => void) | null = null;
  ontrack: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  connectionState = "new";
  localDescription: any = null;
  constructor(_config: any) {}
  getSenders() { return [] as any[]; }
  addTrack() {}
  getTransceivers() { return [] as any[]; }
  async createOffer() { return {} as any; }
  async setLocalDescription() {}
  async getStats() { return new Map(); }
  close() {}
}
(globalThis as any).RTCPeerConnection = FakeRTCPeerConnection;

const QUALITY_1080P = { id: "1080p", label: "Full HD (1080p)", width: 1920, height: 1080 };

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(handlers)) delete handlers[key];
  (host.getActiveStream as any).mockReturnValue(null);
});

describe("createSession", () => {
  it("a fresh owner sees shareSetupOpen after room-joined, not cancelable", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: true,
      peers: [], iceServers: [],
    });
    const s = store.getSnapshot();
    expect(s.entered).toBe(true);
    expect(s.isOwner).toBe(true);
    expect(s.shareSetupOpen).toBe(true);
    expect(s.shareSetupCancelable).toBe(false);
  });

  it("a viewer (not owner) enters straight into the live room, no share setup", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Bruno");
    handlers["room-joined"]({
      selfId: "self", isOwner: false, username: "Bruno", roomCreated: false,
      peers: [{ id: "p1", isOwner: true, sharing: true, username: "Ana" }],
      iceServers: [],
    });
    const s = store.getSnapshot();
    expect(s.entered).toBe(true);
    expect(s.shareSetupOpen).toBe(false);
    expect(s.peers.get("p1")?.username).toBe("Ana");
  });

  it("reconnecting while already sharing re-announces start-sharing without reopening share setup", () => {
    (host.getActiveStream as any).mockReturnValue({
      getVideoTracks: () => [{}],
      getAudioTracks: () => [],
      // room-joined's reconnect-mid-share branch calls the real (unmocked)
      // PeerHub.offer(), which reads stream.getTracks() -- needed on this
      // fake stream too, unlike the other tests' fakes which never reach it.
      getTracks: () => [],
    });
    const store = createStore();
    store.patch({ selfSharing: true });
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: false,
      peers: [{ id: "p1", isOwner: false, sharing: false, username: "Bruno" }],
      iceServers: [],
    });
    expect(signalingInstance.startSharing).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().shareSetupOpen).toBe(false);
    expect(store.getSnapshot().selfSharing).toBe(true);
  });

  it("password-required sets gateStep to password with no error text yet", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "password-required", message: "senha necessária" });
    const s = store.getSnapshot();
    expect(s.gateStep).toBe("password");
    expect(s.passwordError).toBeNull();
    expect(s.joining).toBe(false);
  });

  it("password-incorrect sets a visible error, and retryWithPassword resubmits on the same socket", () => {
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "password-incorrect", message: "senha incorreta" });
    expect(store.getSnapshot().passwordError).toBe("senha incorreta");

    session.retryWithPassword("s3cr3t");
    expect(signalingInstance.joinRoom).toHaveBeenCalledWith("menta-sofa", "s3cr3t", undefined);
    expect(store.getSnapshot().joining).toBe(true);
    // Reuses the existing Signaling instance -- does not create a new socket.
    expect(signalingInstance.connect).toHaveBeenCalledTimes(1);
  });

  it("a non-password error surfaces on state.error without touching gateStep", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "room-full", message: "sala cheia" });
    const s = store.getSnapshot();
    expect(s.error).toBe("sala cheia");
    expect(s.gateStep).toBe("username");
  });

  it("a peer joining while I'm already sharing is recorded (offer is PeerHub's job, out of scope here)", async () => {
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: true,
      peers: [], iceServers: [],
    });
    await session.startSharing(QUALITY_1080P as any, 30);

    handlers["peer-joined"]({ id: "p2", isOwner: false, sharing: false, username: "Carla" });
    expect(store.getSnapshot().peers.get("p2")?.username).toBe("Carla");
  });

  it("stopSharing does not close connections to peers who are sending me their own stream", () => {
    const store = createStore();
    store.updatePeer("p1", { stream: {} as MediaStream, sharing: true });
    // `signaling` is only created by joinRoom() (see services/session.ts and
    // its desktop counterpart) -- join first so stopSharing() has a live
    // socket to announce on, same as any real caller of this API.
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa");
    session.stopSharing();
    // The peer's inbound stream must survive -- only my own capture and
    // announcement stop (spec 3: "parar de compartilhar mantém a pessoa na
    // sala, vendo os outros").
    expect(store.getSnapshot().peers.get("p1")?.stream).not.toBeNull();
    expect(signalingInstance.stopSharing).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().selfSharing).toBe(false);
  });

  it("socket disconnect/reconnect drives status", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["__disconnect"]("transport close");
    expect(store.getSnapshot().status).toBe("reconnecting");
    handlers["__reconnect"]();
    expect(store.getSnapshot().status).toBe("online");
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/session.test.ts`
Expected: FAIL — `Cannot find module '../src/services/session.js'`.

- [ ] **Step 3: Implement `web/src/services/session.ts`**

```ts
// web/src/services/session.ts
import { Signaling } from "../signaling.js";
import { PeerHub, RetryScheduler } from "../rtc.js";
import { buildRTCConfiguration } from "../ice.js";
import { startCapture, switchVideoSource, getActiveStream, stopCapture, onCaptureEnded } from "../host.js";
import type { IceServer, PeerInfo } from "../protocol.js";
import type { QualityPreset } from "../quality.js";
import type { Store } from "../state/store.js";

export interface SessionApi {
  joinRoom(slug: string, password?: string, username?: string): void;
  /** Re-submits join-room on the *existing* connected socket after a
   * password-required/incorrect error -- does not recreate the Signaling
   * instance (matches today's renderPasswordPrompt behavior exactly). */
  retryWithPassword(password: string): void;
  /** Used both by the owner's automatic first-time setup and by the later
   * "Compartilhar" button -- one code path for "about to start sending
   * video" (design §4.3). */
  startSharing(quality: QualityPreset, fps: number): Promise<void>;
  stopSharing(): void;
  switchSource(): Promise<void>;
  disconnect(): void;
}

export function createSession(store: Store, clientId: string): SessionApi {
  let signaling: Signaling | null = null;
  let hub: PeerHub | null = null;
  let currentSlug: string | null = null;
  let currentPassword: string | undefined;
  let currentUsername: string | undefined;
  let currentQuality: QualityPreset | null = null;
  let currentFps: number | null = null;

  function reconnect(peerId: string): void {
    hub?.reset(peerId);
    const stream = getActiveStream();
    if (store.getSnapshot().selfSharing && stream) {
      void hub?.offer(peerId, stream);
    } else {
      signaling?.signal(peerId, { renegotiate: true });
    }
  }
  const retryScheduler = new RetryScheduler(reconnect);

  function makeHub(iceServers: IceServer[]): PeerHub {
    return new PeerHub(buildRTCConfiguration(iceServers), (to, data) => signaling!.signal(to, data), {
      onTrack: (peerId, stream) => {
        store.updatePeer(peerId, { stream, sharing: true });
      },
      onState: (peerId, state) => {
        const existing = store.getSnapshot().peers.get(peerId);
        store.updatePeer(peerId, { state, metrics: existing?.metrics });
        if (state === "connected") {
          retryScheduler.recovered(peerId);
          return;
        }
        // "connecting"/"new" are ordinary steps on the way to "connected",
        // not a lost connection (matches web/src/main.ts's original logic).
        if (state !== "disconnected" && state !== "failed" && state !== "closed") return;
        store.updatePeer(peerId, { stream: null });
        hub?.close(peerId);
        retryScheduler.lost(peerId);
      },
      onMetrics: (peerId, metrics) => {
        store.updatePeer(peerId, { metrics });
      },
    });
  }

  // Deliberately does not close `hub` -- a connection to a peer who is also
  // sending *me* a stream must survive the browser's native "Stop sharing"
  // button, same as a manual stopSharing() call below (fixes a gap in the
  // pre-restyle web/main.ts, which called hub?.closeAll() here -- correct
  // only in the pre-spec-3 single-presenter model, wrong now that other
  // peers may independently be sending streams too).
  onCaptureEnded(() => {
    stopCapture();
    signaling?.stopSharing();
    store.patch({ selfSharing: false, selfStream: null });
  });

  function joinRoom(slug: string, password?: string, username?: string): void {
    currentSlug = slug;
    currentPassword = password;
    currentUsername = username;
    signaling = new Signaling(location.origin, clientId);
    const s = signaling;

    s.on("room-joined", (m) => {
      if (signaling !== s) return;
      hub?.closeAll();
      retryScheduler.clear();
      store.clearPeers();
      hub = makeHub(m.iceServers);
      for (const p of m.peers) {
        store.updatePeer(p.id, { isOwner: p.isOwner, sharing: p.sharing, username: p.username });
      }
      const activeStream = getActiveStream();
      if (activeStream) {
        // Reconnect mid-share: re-offer to everyone and re-announce, no
        // fresh quality/fps ask -- matches desktop's session.ts.
        signaling?.startSharing();
        for (const p of m.peers) void hub.offer(p.id, activeStream);
        store.patch({
          entered: true, joining: false, status: "online",
          isOwner: m.isOwner, username: m.username,
          selfSharing: true, shareSetupOpen: false,
        });
        return;
      }
      store.patch({
        entered: true, joining: false, status: "online",
        isOwner: m.isOwner, username: m.username,
        shareSetupOpen: m.isOwner, shareSetupCancelable: false,
      });
    });

    s.on("peer-joined", (m: PeerInfo) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { isOwner: m.isOwner, sharing: m.sharing, username: m.username });
      const stream = getActiveStream();
      if (store.getSnapshot().selfSharing && stream) void hub?.offer(m.id, stream);
    });

    s.on("peer-sharing", (m) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { sharing: true });
    });

    s.on("peer-stopped-sharing", (m) => {
      if (signaling !== s) return;
      store.updatePeer(m.id, { sharing: false, stream: null });
      hub?.close(m.id);
      retryScheduler.stop(m.id);
    });

    s.on("signal", (m) => {
      if (signaling !== s) return;
      const data = m.data as any;
      const stream = getActiveStream();
      if (data?.renegotiate && store.getSnapshot().selfSharing && stream) {
        hub?.reset(m.from);
        void hub?.offer(m.from, stream);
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
      if (m.code === "password-required" || m.code === "password-incorrect") {
        store.patch({
          joining: false,
          gateStep: "password",
          passwordError: m.code === "password-incorrect" ? "senha incorreta" : null,
        });
        return;
      }
      store.patch({ joining: false, error: m.message });
    });

    s.onConnect(() => s.joinRoom(slug, currentPassword, currentUsername));
    s.onReconnect(() => store.patch({ status: "online" }));
    s.onDisconnect(() => store.patch({ status: "reconnecting" }));
    s.onConnectError(() => store.patch({ status: "reconnecting" }));
    s.connect();
  }

  function retryWithPassword(password: string): void {
    if (!signaling || !currentSlug) return;
    currentPassword = password;
    store.patch({ joining: true });
    signaling.joinRoom(currentSlug, password, currentUsername);
  }

  async function startSharing(quality: QualityPreset, fps: number): Promise<void> {
    currentQuality = quality;
    currentFps = fps;
    let stream: MediaStream;
    try {
      stream = await startCapture({ width: quality.width, height: quality.height, frameRate: fps });
    } catch {
      store.patch({ error: "captura de tela negada — tente novamente" });
      return;
    }
    store.patch({ selfSharing: true, selfStream: stream, shareSetupOpen: false });
    signaling?.startSharing();
    for (const id of store.getSnapshot().peers.keys()) void hub?.offer(id, stream);
  }

  function stopSharing(): void {
    stopCapture();
    signaling?.stopSharing();
    store.patch({ selfSharing: false, selfStream: null });
  }

  async function switchSource(): Promise<void> {
    if (!hub || !currentQuality || currentFps === null) return;
    const newTrack = await switchVideoSource({
      width: currentQuality.width,
      height: currentQuality.height,
      frameRate: currentFps,
    });
    await hub.replaceVideoTrack(newTrack);
    const stream = getActiveStream();
    if (stream) store.patch({ selfStream: stream });
  }

  function disconnect(): void {
    if (store.getSnapshot().selfSharing) stopCapture();
    signaling?.disconnect();
  }

  return { joinRoom, retryWithPassword, startSharing, stopSharing, switchSource, disconnect };
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/session.test.ts`
Expected: PASS, all 9 tests.

- [ ] **Step 5: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add web/src/services/session.ts web/test/session.test.ts
git commit -m "feat(web): add services/session.ts -- Signaling+PeerHub+capture orchestration"
```

---

## Task 4: `app/useLocation.ts` + `app/useIsMobile.ts`

**Files:**
- Create: `web/src/app/useLocation.ts`, `web/src/app/useIsMobile.ts`
- Test: `web/test/useLocation.test.tsx`, `web/test/useIsMobile.test.tsx`

**Interfaces:**
- Produces: `useLocation(): { pathname: string; navigate: (path: string, password?: string) => void }`.
  `MOBILE_BREAKPOINT_QUERY = "(max-width: 639px)"`, `useIsMobile(): boolean`. Every view
  task from Task 5 onward consumes `useIsMobile`; `Task 12` consumes `useLocation`.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/useLocation.test.tsx
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useLocation } from "../src/app/useLocation.js";

describe("useLocation", () => {
  afterEach(() => {
    history.pushState(null, "", "/");
  });

  it("starts from the current pathname", () => {
    history.pushState(null, "", "/room/abc123");
    const { result } = renderHook(() => useLocation());
    expect(result.current.pathname).toBe("/room/abc123");
  });

  it("navigate() pushes the path and updates pathname", () => {
    const { result } = renderHook(() => useLocation());
    act(() => result.current.navigate("/room/xyz789"));
    expect(result.current.pathname).toBe("/room/xyz789");
    expect(location.pathname).toBe("/room/xyz789");
  });

  it("navigate() with a password appends it as a hash fragment, never a query string", () => {
    const { result } = renderHook(() => useLocation());
    act(() => result.current.navigate("/room/xyz789", "s3cr3t"));
    expect(location.hash).toBe("#pwd=s3cr3t");
    expect(location.search).toBe("");
  });

  it("reacts to popstate (back/forward)", () => {
    history.pushState(null, "", "/room/abc123");
    const { result } = renderHook(() => useLocation());
    act(() => {
      history.pushState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(result.current.pathname).toBe("/");
  });
});
```

```tsx
// web/test/useIsMobile.test.tsx
import { describe, it, expect } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useIsMobile } from "../src/app/useIsMobile.js";
import { mockMatchMedia } from "./helpers/matchMedia.js";

describe("useIsMobile", () => {
  it("reflects matchMedia's initial value", () => {
    mockMatchMedia(true);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(true);
  });

  it("updates when the media query's match state changes", () => {
    const mql = mockMatchMedia(false);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(false);
    act(() => mql.set(true));
    expect(result.current).toBe(true);
  });
});
```

- [ ] **Step 2: Run to confirm they fail**

Run: `cd web && npx vitest run test/useLocation.test.tsx test/useIsMobile.test.tsx`
Expected: FAIL — modules don't exist yet.

- [ ] **Step 3: Implement both hooks**

```ts
// web/src/app/useLocation.ts
import { useCallback, useEffect, useState } from "react";

export interface LocationApi {
  pathname: string;
  /** A hash fragment, not a query string: fragments are never sent to the
   * server (never in access logs) and are stripped from the Referer header
   * on any cross-origin request -- a query-string password would leak
   * through both (matches the original web/src/main.ts's go()). */
  navigate: (path: string, password?: string) => void;
}

export function useLocation(): LocationApi {
  const [pathname, setPathname] = useState(location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((path: string, password?: string) => {
    const url = password ? `${path}#pwd=${encodeURIComponent(password)}` : path;
    history.pushState(null, "", url);
    setPathname(path);
  }, []);

  return { pathname, navigate };
}
```

```ts
// web/src/app/useIsMobile.ts
import { useEffect, useState } from "react";

export const MOBILE_BREAKPOINT_QUERY = "(max-width: 639px)";

export function useIsMobile(): boolean {
  const [isMobile, setIsMobile] = useState(() => window.matchMedia(MOBILE_BREAKPOINT_QUERY).matches);
  useEffect(() => {
    const mql = window.matchMedia(MOBILE_BREAKPOINT_QUERY);
    const onChange = () => setIsMobile(mql.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);
  return isMobile;
}
```

- [ ] **Step 4: Run to confirm they pass**

Run: `cd web && npx vitest run test/useLocation.test.tsx test/useIsMobile.test.tsx`
Expected: PASS, 4 + 2 tests.

- [ ] **Step 5: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add web/src/app/useLocation.ts web/src/app/useIsMobile.ts \
  web/test/useLocation.test.tsx web/test/useIsMobile.test.tsx
git commit -m "feat(web): add useLocation and useIsMobile hooks"
```

---

## Task 5: `views/Landing.tsx`

**Files:**
- Create: `web/src/views/Landing.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/Landing.test.tsx`

**Interfaces:**
- Consumes: `useIsMobile` from `../app/useIsMobile.js` (Task 4).
- Produces: `LandingProps { onCreate: (password?: string) => void; onJoin: (slug: string) => void }`,
  `Landing(props: LandingProps): JSX.Element`. Consumed by `App.tsx` in Task 12.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/Landing.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Landing } from "../src/views/Landing.js";
import { mockMatchMedia } from "./helpers/matchMedia.js";

describe("Landing", () => {
  it("shows create and join on desktop widths", () => {
    mockMatchMedia(false);
    render(<Landing onCreate={vi.fn()} onJoin={vi.fn()} />);
    expect(screen.getByText("Criar sala")).toBeInTheDocument();
    expect(screen.getByText("Entrar")).toBeInTheDocument();
  });

  it("hides Criar sala below the mobile breakpoint, keeps Entrar", () => {
    mockMatchMedia(true);
    render(<Landing onCreate={vi.fn()} onJoin={vi.fn()} />);
    expect(screen.queryByText("Criar sala")).not.toBeInTheDocument();
    expect(screen.getByText("Entrar")).toBeInTheDocument();
  });

  it("calls onCreate with the password field's value", () => {
    mockMatchMedia(false);
    const onCreate = vi.fn();
    render(<Landing onCreate={onCreate} onJoin={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("senha (opcional)"), { target: { value: "abc123" } });
    fireEvent.click(screen.getByText("Criar sala"));
    expect(onCreate).toHaveBeenCalledWith("abc123");
  });

  it("calls onCreate with undefined when the password field is empty", () => {
    mockMatchMedia(false);
    const onCreate = vi.fn();
    render(<Landing onCreate={onCreate} onJoin={vi.fn()} />);
    fireEvent.click(screen.getByText("Criar sala"));
    expect(onCreate).toHaveBeenCalledWith(undefined);
  });

  it("calls onJoin with the trimmed, lowercased slug on submit", () => {
    mockMatchMedia(false);
    const onJoin = vi.fn();
    render(<Landing onCreate={vi.fn()} onJoin={onJoin} />);
    fireEvent.change(screen.getByLabelText("código da sala"), { target: { value: "  MENTA-Sofa  " } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(onJoin).toHaveBeenCalledWith("menta-sofa");
  });

  it("does not call onJoin when the slug field is empty", () => {
    mockMatchMedia(false);
    const onJoin = vi.fn();
    render(<Landing onCreate={vi.fn()} onJoin={onJoin} />);
    fireEvent.click(screen.getByText("Entrar"));
    expect(onJoin).not.toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/Landing.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/Landing.tsx`**

```tsx
// web/src/views/Landing.tsx
import { useState, type JSX } from "react";
import { useIsMobile } from "../app/useIsMobile.js";

export interface LandingProps {
  onCreate: (password?: string) => void;
  onJoin: (slug: string) => void;
}

export function Landing({ onCreate, onJoin }: LandingProps): JSX.Element {
  const isMobile = useIsMobile();
  const [createPassword, setCreatePassword] = useState("");
  const [joinSlug, setJoinSlug] = useState("");

  return (
    <section className="landing">
      <div className="landing__stripe" aria-hidden="true">
        <span style={{ background: "var(--room-manga)" }} />
        <span style={{ background: "var(--room-framboesa)" }} />
        <span style={{ background: "var(--room-menta)" }} />
        <span style={{ background: "var(--room-ceu)" }} />
        <span style={{ background: "var(--room-uva)" }} />
      </div>
      <h1>vsbl</h1>
      <p className="landing__tag">Compartilhamento de tela P2P de baixa latência.</p>

      {!isMobile && (
        <>
          <label htmlFor="create-password">
            senha (opcional)
            <input
              id="create-password"
              type="password"
              autoComplete="off"
              value={createPassword}
              onChange={(e) => setCreatePassword(e.target.value)}
            />
          </label>
          <button type="button" className="landing__primary" onClick={() => onCreate(createPassword || undefined)}>
            Criar sala
          </button>
          <div className="landing__divider">ou</div>
        </>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          const slug = joinSlug.trim().toLowerCase();
          if (slug) onJoin(slug);
        }}
      >
        <label htmlFor="join-slug">
          código da sala
          <input
            id="join-slug"
            autoComplete="off"
            value={joinSlug}
            onChange={(e) => setJoinSlug(e.target.value)}
          />
        </label>
        <button type="submit" className="landing__secondary">Entrar</button>
      </form>

      <p className="landing__download">
        Prefere um app? <a href="/download/vsbl-setup.exe">Baixar pra Windows</a>
      </p>
    </section>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/Landing.test.tsx`
Expected: PASS, 6 tests.

- [ ] **Step 5: Append Landing styles to `web/src/app.css`**

```css
/* ---------- Landing ---------- */

.landing {
  max-width: 380px;
  margin: 15vh auto 0;
  padding: 0 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: center;
}
.landing__stripe {
  display: flex;
  height: 5px;
  border-radius: 3px;
  overflow: hidden;
  margin-bottom: 8px;
}
.landing__stripe span { flex: 1; }
.landing h1 {
  font-family: var(--font-display);
  font-weight: 600;
  font-size: 2.4rem;
  letter-spacing: -0.02em;
}
.landing__tag { color: var(--muted); font-size: .85rem; margin-bottom: 8px; }
.landing__primary {
  background: var(--accent);
  color: var(--base);
  border-color: var(--accent);
  font-weight: 600;
}
.landing__divider { color: var(--muted); font-size: .75rem; margin: 4px 0; }
.landing__download { color: var(--muted); font-size: .8rem; margin-top: 12px; }
.landing__download a { color: var(--room-ceu); }
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/Landing.tsx web/test/Landing.test.tsx web/src/app.css
git commit -m "feat(web): add Landing view -- brand identity, hides Criar sala on mobile"
```

---

## Task 6: `views/RoomGate.tsx`

**Files:**
- Create: `web/src/views/RoomGate.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/RoomGate.test.tsx`

**Interfaces:**
- Produces: `RoomGateProps { roomName: string; slug: string; username: string; gateStep:
  "username" | "password"; joining: boolean; passwordError: string | null;
  onSubmitUsername: (username: string) => void; onSubmitPassword: (password: string) => void }`,
  `RoomGate(props: RoomGateProps): JSX.Element`. Consumed by `Room.tsx` in Task 12.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/RoomGate.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RoomGate } from "../src/views/RoomGate.js";

const realLocation = window.location;

beforeEach(() => {
  // RoomGate attempts window.location.href = "vsbl://..." on mount (the
  // deep-link fallback attempt, matching the original ui.ts). jsdom doesn't
  // implement navigation to a scheme it doesn't know, so swap in a plain
  // mutable object for the duration of this file's tests only.
  delete (window as any).location;
  (window as any).location = { ...realLocation, href: "" };
});

afterEach(() => {
  (window as any).location = realLocation;
});

function baseProps(overrides: Partial<Parameters<typeof RoomGate>[0]> = {}) {
  return {
    roomName: "menta-sofá",
    slug: "menta-sofa",
    username: "",
    gateStep: "username" as const,
    joining: false,
    passwordError: null,
    onSubmitUsername: vi.fn(),
    onSubmitPassword: vi.fn(),
    ...overrides,
  };
}

describe("RoomGate", () => {
  it("shows the username form by default, pre-filled from props", () => {
    render(<RoomGate {...baseProps({ username: "Ana" })} />);
    expect(screen.getByLabelText(/seu nome/)).toHaveValue("Ana");
    expect(screen.getByText("Entrar na sala")).toBeInTheDocument();
  });

  it("submits the entered username", () => {
    const props = baseProps();
    render(<RoomGate {...props} />);
    fireEvent.change(screen.getByLabelText(/seu nome/), { target: { value: "Bruno" } });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(props.onSubmitUsername).toHaveBeenCalledWith("Bruno");
  });

  it("disables the submit button while joining", () => {
    render(<RoomGate {...baseProps({ joining: true })} />);
    expect(screen.getByText("Entrar na sala")).toBeDisabled();
  });

  it("shows the password form when gateStep is password, with the error if given", () => {
    render(<RoomGate {...baseProps({ gateStep: "password", passwordError: "senha incorreta" })} />);
    expect(screen.getByText("senha incorreta")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("senha")).toBeInTheDocument();
  });

  it("submits the entered password", () => {
    const props = baseProps({ gateStep: "password" as const });
    render(<RoomGate {...props} />);
    fireEvent.change(screen.getByPlaceholderText("senha"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(props.onSubmitPassword).toHaveBeenCalledWith("s3cr3t");
  });

  it("shows the room's display name", () => {
    render(<RoomGate {...baseProps({ roomName: "céu-pizza" })} />);
    expect(screen.getByText("céu-pizza")).toBeInTheDocument();
  });

  it("renders an Abrir no app fallback button", () => {
    render(<RoomGate {...baseProps()} />);
    expect(screen.getByText("Abrir no app")).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/RoomGate.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/RoomGate.tsx`**

```tsx
// web/src/views/RoomGate.tsx
import { useEffect, useState, type JSX } from "react";

export interface RoomGateProps {
  roomName: string;
  slug: string;
  username: string;
  gateStep: "username" | "password";
  joining: boolean;
  passwordError: string | null;
  onSubmitUsername: (username: string) => void;
  onSubmitPassword: (password: string) => void;
}

export function RoomGate({
  roomName, slug, username, gateStep, joining, passwordError, onSubmitUsername, onSubmitPassword,
}: RoomGateProps): JSX.Element {
  const [usernameInput, setUsernameInput] = useState(username);
  const [passwordInput, setPasswordInput] = useState("");

  // Best-effort: if vsbl is installed and registered as the vsbl:// handler,
  // this either silently opens it or prompts the OS/browser to confirm --
  // never a hard failure either way (design §6, unchanged from spec 3).
  // The visible button below is the reliable fallback.
  useEffect(() => {
    try {
      window.location.href = `vsbl://room/${slug}`;
    } catch {
      // Some browsers (and jsdom, in tests) reject an unknown scheme
      // outright instead of silently no-op-ing -- the button is the
      // reliable path either way.
    }
  }, [slug]);

  return (
    <section className="room-gate">
      <p className="room-gate__room">sala <code>{roomName}</code></p>

      {gateStep === "username" ? (
        <form onSubmit={(e) => { e.preventDefault(); onSubmitUsername(usernameInput); }}>
          <label htmlFor="username-input">
            seu nome (opcional)
            <input
              id="username-input"
              placeholder="Anônimo"
              autoComplete="off"
              value={usernameInput}
              onChange={(e) => setUsernameInput(e.target.value)}
            />
          </label>
          <button type="submit" disabled={joining}>Entrar na sala</button>
          <p className="room-gate__hint">O áudio começa após esse clique (política de autoplay do navegador).</p>
        </form>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (passwordInput) onSubmitPassword(passwordInput); }}>
          <p>Esta sala requer uma senha.</p>
          {passwordError && <p className="room-gate__error">{passwordError}</p>}
          <input
            type="password"
            placeholder="senha"
            autoComplete="off"
            autoFocus
            value={passwordInput}
            onChange={(e) => setPasswordInput(e.target.value)}
          />
          <button type="submit" disabled={joining}>Entrar</button>
        </form>
      )}

      <button
        type="button"
        className="room-gate__open-app"
        onClick={() => { window.location.href = `vsbl://room/${slug}`; }}
      >
        Abrir no app
      </button>
    </section>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/RoomGate.test.tsx`
Expected: PASS, 7 tests.

- [ ] **Step 5: Append RoomGate styles to `web/src/app.css`**

```css
/* ---------- RoomGate ---------- */

.room-gate {
  max-width: 380px;
  margin: 15vh auto 0;
  padding: 0 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: center;
}
.room-gate__room { color: var(--muted); font-size: .9rem; }
.room-gate form { display: flex; flex-direction: column; gap: 10px; }
.room-gate__hint { color: var(--muted); font-size: .75rem; }
.room-gate__error { color: var(--reconnecting); font-size: .85rem; }
.room-gate__open-app { margin-top: 8px; font-size: .8rem; }
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/RoomGate.tsx web/test/RoomGate.test.tsx web/src/app.css
git commit -m "feat(web): add RoomGate view -- username/password entry + deep-link fallback"
```

---

## Task 7: `views/ShareSetupGate.tsx`

**Files:**
- Create: `web/src/views/ShareSetupGate.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/ShareSetupGate.test.tsx`

**Interfaces:**
- Consumes: `QUALITY_PRESETS`, `DEFAULT_QUALITY_ID`, `FPS_OPTIONS`, `DEFAULT_FPS`,
  `findQualityPreset`, `QualityPreset` from `../quality.js` (unchanged, already exists).
- Produces: `ShareSetupGateProps { onStart: (quality: QualityPreset, fps: number) => void;
  onCancel?: () => void }`, `ShareSetupGate(props): JSX.Element`. Consumed by `Room.tsx`
  in Task 12 — `onCancel` is passed only for the mid-session "Compartilhar" entry point
  (design §4.3), undefined for the owner's automatic first-time setup.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/ShareSetupGate.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShareSetupGate } from "../src/views/ShareSetupGate.js";

describe("ShareSetupGate", () => {
  it("starts with 1080p/30fps defaults and no warning", () => {
    render(<ShareSetupGate onStart={vi.fn()} />);
    expect(screen.getByDisplayValue("Full HD (1080p)")).toBeInTheDocument();
    expect(screen.getByDisplayValue("30 fps")).toBeInTheDocument();
    expect(screen.queryByText(/pesado/)).not.toBeInTheDocument();
  });

  it("shows the warning for 4K", () => {
    render(<ShareSetupGate onStart={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Qualidade"), { target: { value: "2160p" } });
    expect(screen.getByText(/Muito pesado/)).toBeInTheDocument();
  });

  it("calls onStart with the selected preset and fps", () => {
    const onStart = vi.fn();
    render(<ShareSetupGate onStart={onStart} />);
    fireEvent.change(screen.getByLabelText("Qualidade"), { target: { value: "720p" } });
    fireEvent.change(screen.getByLabelText("Taxa de quadros"), { target: { value: "60" } });
    fireEvent.click(screen.getByText("Iniciar compartilhamento"));
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ id: "720p" }), 60);
  });

  it("shows Cancelar only when onCancel is given, and calls it", () => {
    const onCancel = vi.fn();
    const { rerender } = render(<ShareSetupGate onStart={vi.fn()} />);
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();
    rerender(<ShareSetupGate onStart={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/ShareSetupGate.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/ShareSetupGate.tsx`**

```tsx
// web/src/views/ShareSetupGate.tsx
import { useState, type JSX } from "react";
import { QUALITY_PRESETS, DEFAULT_QUALITY_ID, FPS_OPTIONS, DEFAULT_FPS, findQualityPreset } from "../quality.js";
import type { QualityPreset } from "../quality.js";

export interface ShareSetupGateProps {
  onStart: (quality: QualityPreset, fps: number) => void;
  onCancel?: () => void;
}

export function ShareSetupGate({ onStart, onCancel }: ShareSetupGateProps): JSX.Element {
  const [qualityId, setQualityId] = useState(DEFAULT_QUALITY_ID);
  const [fps, setFps] = useState(DEFAULT_FPS);
  const preset = findQualityPreset(qualityId);

  return (
    <section className="share-setup-gate">
      <p>Configurar compartilhamento</p>
      <div className="share-setup-gate__row">
        <label htmlFor="quality-select">
          Qualidade
          <select id="quality-select" value={qualityId} onChange={(e) => setQualityId(e.target.value)}>
            {QUALITY_PRESETS.map((q) => (
              <option key={q.id} value={q.id}>{q.label}</option>
            ))}
          </select>
        </label>
        <label htmlFor="fps-select">
          Taxa de quadros
          <select id="fps-select" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
            {FPS_OPTIONS.map((f) => (
              <option key={f} value={f}>{f} fps</option>
            ))}
          </select>
        </label>
      </div>
      {preset.warning && <p className="share-setup-gate__warning">{preset.warning}</p>}
      <div className="share-setup-gate__actions">
        {onCancel && <button type="button" onClick={onCancel}>Cancelar</button>}
        <button type="button" className="share-setup-gate__start" onClick={() => onStart(preset, fps)}>
          Iniciar compartilhamento
        </button>
      </div>
    </section>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/ShareSetupGate.test.tsx`
Expected: PASS, 4 tests.

- [ ] **Step 5: Append ShareSetupGate styles to `web/src/app.css`**

```css
/* ---------- ShareSetupGate ---------- */

.share-setup-gate {
  max-width: 420px;
  margin: 15vh auto 0;
  padding: 0 16px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  text-align: center;
}
.share-setup-gate__row { display: flex; gap: 12px; }
.share-setup-gate__row label { flex: 1; }
.share-setup-gate__warning { color: var(--reconnecting); font-size: .8rem; }
.share-setup-gate__actions { display: flex; gap: 8px; justify-content: center; }
.share-setup-gate__start { background: var(--accent); color: var(--base); border-color: var(--accent); font-weight: 600; }
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/ShareSetupGate.tsx web/test/ShareSetupGate.test.tsx web/src/app.css
git commit -m "feat(web): add ShareSetupGate -- quality/fps, reused by create and mid-session share"
```

---

## Task 8: `views/ControlsBar.tsx`

**Files:**
- Create: `web/src/views/ControlsBar.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/ControlsBar.test.tsx`

**Interfaces:**
- Produces: `ControlsBarProps { isMobile: boolean; selfSharing: boolean; audioMuted:
  boolean; isFullscreen: boolean; onToggleMute: () => void; onToggleFullscreen: () => void;
  onShare: () => void; onSwitchSource: () => void; onStop: () => void }`,
  `ControlsBar(props): JSX.Element`. Consumed by `LiveRoom.tsx` in Task 11.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/ControlsBar.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ControlsBar } from "../src/views/ControlsBar.js";

function renderBar(overrides: Partial<Parameters<typeof ControlsBar>[0]> = {}) {
  const props = {
    isMobile: false,
    selfSharing: false,
    audioMuted: true,
    isFullscreen: false,
    onToggleMute: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onShare: vi.fn(),
    onSwitchSource: vi.fn(),
    onStop: vi.fn(),
    ...overrides,
  };
  render(<ControlsBar {...props} />);
  return props;
}

describe("ControlsBar", () => {
  it("always shows mute and fullscreen, on mobile too", () => {
    renderBar({ isMobile: true });
    expect(screen.getByLabelText("Ativar áudio")).toBeInTheDocument();
    expect(screen.getByLabelText("Tela cheia")).toBeInTheDocument();
  });

  it("shows Compartilhar on desktop when not sharing", () => {
    renderBar({ isMobile: false, selfSharing: false });
    expect(screen.getByText("Compartilhar")).toBeInTheDocument();
  });

  it("shows Trocar fonte and Parar on desktop when sharing, not Compartilhar", () => {
    renderBar({ isMobile: false, selfSharing: true });
    expect(screen.getByText("Trocar fonte")).toBeInTheDocument();
    expect(screen.getByText("Parar")).toBeInTheDocument();
    expect(screen.queryByText("Compartilhar")).not.toBeInTheDocument();
  });

  it("hides Compartilhar, Trocar fonte and Parar on mobile regardless of sharing state", () => {
    renderBar({ isMobile: true, selfSharing: true });
    expect(screen.queryByText("Compartilhar")).not.toBeInTheDocument();
    expect(screen.queryByText("Trocar fonte")).not.toBeInTheDocument();
    expect(screen.queryByText("Parar")).not.toBeInTheDocument();
  });

  it("reflects audioMuted/isFullscreen in the button labels", () => {
    renderBar({ audioMuted: false, isFullscreen: true });
    expect(screen.getByLabelText("Silenciar")).toBeInTheDocument();
    expect(screen.getByLabelText("Sair da tela cheia")).toBeInTheDocument();
  });

  it("calls onToggleMute, onToggleFullscreen, onShare, onSwitchSource, onStop when clicked", () => {
    const props = renderBar({ selfSharing: true });
    fireEvent.click(screen.getByLabelText("Ativar áudio"));
    fireEvent.click(screen.getByLabelText("Tela cheia"));
    fireEvent.click(screen.getByText("Trocar fonte"));
    fireEvent.click(screen.getByText("Parar"));
    expect(props.onToggleMute).toHaveBeenCalledTimes(1);
    expect(props.onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(props.onSwitchSource).toHaveBeenCalledTimes(1);
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/ControlsBar.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/ControlsBar.tsx`**

```tsx
// web/src/views/ControlsBar.tsx
import type { JSX } from "react";

export interface ControlsBarProps {
  isMobile: boolean;
  selfSharing: boolean;
  audioMuted: boolean;
  isFullscreen: boolean;
  onToggleMute: () => void;
  onToggleFullscreen: () => void;
  onShare: () => void;
  onSwitchSource: () => void;
  onStop: () => void;
}

export function ControlsBar({
  isMobile, selfSharing, audioMuted, isFullscreen,
  onToggleMute, onToggleFullscreen, onShare, onSwitchSource, onStop,
}: ControlsBarProps): JSX.Element {
  return (
    <div className="controls-bar">
      <button
        type="button"
        className="controls-bar__btn"
        onClick={onToggleMute}
        aria-label={audioMuted ? "Ativar áudio" : "Silenciar"}
      >
        {audioMuted ? "🔇" : "🔊"}
      </button>
      <button
        type="button"
        className="controls-bar__btn"
        onClick={onToggleFullscreen}
        aria-label={isFullscreen ? "Sair da tela cheia" : "Tela cheia"}
      >
        {isFullscreen ? "🗗" : "⛶"}
      </button>
      {!isMobile && selfSharing && (
        <>
          <button type="button" onClick={onSwitchSource}>Trocar fonte</button>
          <button type="button" className="controls-bar__stop" onClick={onStop}>Parar</button>
        </>
      )}
      {!isMobile && !selfSharing && (
        <button type="button" className="controls-bar__share" onClick={onShare}>Compartilhar</button>
      )}
    </div>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/ControlsBar.test.tsx`
Expected: PASS, 6 tests.

- [ ] **Step 5: Append ControlsBar styles to `web/src/app.css`**

```css
/* ---------- ControlsBar (floating, bottom-center) ---------- */

.controls-bar {
  position: fixed;
  left: 50%;
  bottom: 16px;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  background: rgba(26, 29, 36, .9);
  backdrop-filter: blur(6px);
  border: 1px solid var(--line);
  border-radius: 999px;
  z-index: 3;
}
.controls-bar__btn {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 1rem;
}
.controls-bar__share {
  background: var(--accent);
  color: var(--base);
  border-color: var(--accent);
  font-weight: 600;
}
.controls-bar__stop { color: var(--live); border-color: var(--live); }
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/ControlsBar.tsx web/test/ControlsBar.test.tsx web/src/app.css
git commit -m "feat(web): add ControlsBar -- floating pill, share/switch/stop desktop-only"
```

---

## Task 9: `views/Grid.tsx`

**Files:**
- Create: `web/src/views/Grid.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/Grid.test.tsx`

**Interfaces:**
- Consumes: `RemotePeer` from `../state/store.js` (Task 2); `attachStream` from
  `../viewer.js` (unchanged, already exists).
- Produces: `GridProps { peers: ReadonlyMap<string, RemotePeer>; selfStream: MediaStream |
  null; selfUsername: string; audioMuted: boolean }`, `Grid(props): JSX.Element`. Consumed
  by `LiveRoom.tsx` in Task 11.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/Grid.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Grid } from "../src/views/Grid.js";
import type { RemotePeer } from "../src/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false,
    sharing: false,
    username: "Anônimo",
    stream: null,
    state: "new",
    metrics: { rttMs: null, fps: null, limitation: null },
    ...overrides,
  };
}

describe("Grid", () => {
  it("shows an empty message when nobody is sharing and I'm not either", () => {
    render(<Grid peers={new Map()} selfStream={null} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Ninguém está compartilhando a tela ainda.")).toBeInTheDocument();
  });

  it("renders one tile per peer with a stream, labeled with their username", () => {
    const stream = {} as MediaStream;
    const peers = new Map([
      ["peer-1", fakePeer({ username: "Ana", sharing: true, stream })],
      ["peer-2", fakePeer({ username: "Bruno", sharing: false, stream: null })],
    ]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.queryByText("Bruno")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("includes my own tile, always muted regardless of audioMuted", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="Ana" audioMuted={false} />);
    expect(screen.getByText("Ana (você)")).toBeInTheDocument();
    const video = document.querySelector('[data-peer="self"] video') as HTMLVideoElement;
    expect(video.muted).toBe(true);
  });

  it("falls back to Anônimo for my own tile label when I have no username set", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });

  it("applies audioMuted to remote peer tiles, not to my own", () => {
    const stream = {} as MediaStream;
    const peers = new Map([["peer-1", fakePeer({ sharing: true, stream, username: "Ana" })]]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" audioMuted={false} />);
    const video = document.querySelector('[data-peer="peer-1"] video') as HTMLVideoElement;
    expect(video.muted).toBe(false);
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/Grid.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/Grid.tsx`**

```tsx
// web/src/views/Grid.tsx
import { useEffect, useRef, type JSX } from "react";
import type { RemotePeer } from "../state/store.js";
import { attachStream } from "../viewer.js";

function GridTile({
  id, stream, username, muted,
}: {
  id: string;
  stream: MediaStream;
  username: string;
  muted: boolean;
}): JSX.Element {
  const videoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (videoRef.current) void attachStream(videoRef.current, stream);
  }, [stream]);
  return (
    <div className="grid-tile" data-peer={id}>
      <video ref={videoRef} autoPlay playsInline muted={muted} />
      <span className="grid-tile__username">{username}</span>
    </div>
  );
}

export interface GridProps {
  peers: ReadonlyMap<string, RemotePeer>;
  /** My own active capture, if I'm currently sharing -- shown as one more
   * tile in the same grid, not a separate preview element. */
  selfStream: MediaStream | null;
  selfUsername: string;
  /** Whether remote peers' audio plays -- never applies to my own tile,
   * which is always muted to avoid echo (design §4.4, store.ts §2). */
  audioMuted: boolean;
}

export function Grid({ peers, selfStream, selfUsername, audioMuted }: GridProps): JSX.Element {
  const sharingPeers = [...peers.entries()].filter(([, p]) => p.stream !== null);
  if (sharingPeers.length === 0 && !selfStream) {
    return <p className="grid grid--empty">Ninguém está compartilhando a tela ainda.</p>;
  }
  return (
    <div className="grid">
      {selfStream && (
        <GridTile id="self" stream={selfStream} username={`${selfUsername || "Anônimo"} (você)`} muted />
      )}
      {sharingPeers.map(([id, peer]) => (
        <GridTile key={id} id={id} stream={peer.stream!} username={peer.username} muted={audioMuted} />
      ))}
    </div>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/Grid.test.tsx`
Expected: PASS, 5 tests.

- [ ] **Step 5: Append Grid styles to `web/src/app.css`**

```css
/* ---------- Grid (everyone currently sharing) ---------- */

.grid {
  position: absolute;
  inset: 0;
  padding: 8px;
  padding-top: 40px;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  grid-auto-rows: minmax(140px, 1fr);
  gap: 8px;
  overflow-y: auto;
  background: #000;
}
.grid--empty {
  display: flex;
  align-items: center;
  justify-content: center;
  position: absolute;
  inset: 0;
  padding-top: 40px;
  color: var(--muted);
  font-size: .9rem;
  text-align: center;
}
.grid-tile { position: relative; background: #000; border-radius: 8px; overflow: hidden; min-height: 0; }
.grid-tile video { width: 100%; height: 100%; object-fit: contain; display: block; }
.grid-tile__username {
  position: absolute;
  left: 6px;
  bottom: 6px;
  padding: 2px 8px;
  border-radius: 6px;
  background: rgba(0, 0, 0, .6);
  color: var(--text);
  font-size: .75rem;
}

@media (max-width: 639px) {
  .grid { grid-template-columns: 1fr; }
}
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/Grid.tsx web/test/Grid.test.tsx web/src/app.css
git commit -m "feat(web): add Grid -- full-screen tiles, self-preview, global mute"
```

---

## Task 10: `views/ParticipantsPanel.tsx`

**Files:**
- Create: `web/src/views/ParticipantsPanel.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/ParticipantsPanel.test.tsx`

**Interfaces:**
- Consumes: `RemotePeer` from `../state/store.js` (Task 2).
- Produces: `ParticipantsPanelProps { peers: ReadonlyMap<string, RemotePeer>;
  selfUsername: string; selfSharing: boolean; open: boolean; onClose: () => void }`,
  `ParticipantsPanel(props): JSX.Element | null`. Consumed by `LiveRoom.tsx` in Task 11.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/ParticipantsPanel.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ParticipantsPanel } from "../src/views/ParticipantsPanel.js";
import type { RemotePeer } from "../src/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false, sharing: false, username: "Anônimo", stream: null,
    state: "connected", metrics: { rttMs: null, fps: null, limitation: null },
    ...overrides,
  };
}

describe("ParticipantsPanel", () => {
  it("renders nothing when closed", () => {
    const { container } = render(
      <ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open={false} onClose={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("lists self and each peer with username and a sharing badge", () => {
    const peers = new Map([["p1", fakePeer({ username: "Ana", sharing: true })]]);
    render(<ParticipantsPanel peers={peers} selfUsername="Bruno" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("Bruno (você)")).toBeInTheDocument();
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.getAllByText("compartilhando")).toHaveLength(1);
  });

  it("shows a sharing badge for me too when I'm sharing", () => {
    render(<ParticipantsPanel peers={new Map()} selfUsername="Ana" selfSharing open onClose={vi.fn()} />);
    expect(screen.getAllByText("compartilhando")).toHaveLength(1);
  });

  it("falls back to Anônimo for an empty self username", () => {
    render(<ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });

  it("translates a peer's connection state to a Portuguese label", () => {
    const peers = new Map([["p1", fakePeer({ username: "Ana", state: "disconnected" })]]);
    render(<ParticipantsPanel peers={peers} selfUsername="" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("reconectando")).toBeInTheDocument();
  });

  it("calls onClose when the close button is clicked", () => {
    const onClose = vi.fn();
    render(<ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open onClose={onClose} />);
    fireEvent.click(screen.getByLabelText("Fechar"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/ParticipantsPanel.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/ParticipantsPanel.tsx`**

```tsx
// web/src/views/ParticipantsPanel.tsx
import type { JSX } from "react";
import type { RemotePeer } from "../state/store.js";

const STATE_LABEL: Record<RTCPeerConnectionState, string> = {
  new: "conectando",
  connecting: "conectando",
  connected: "conectado",
  disconnected: "reconectando",
  failed: "reconectando",
  closed: "desconectado",
};

export interface ParticipantsPanelProps {
  peers: ReadonlyMap<string, RemotePeer>;
  selfUsername: string;
  selfSharing: boolean;
  open: boolean;
  onClose: () => void;
}

export function ParticipantsPanel({
  peers, selfUsername, selfSharing, open, onClose,
}: ParticipantsPanelProps): JSX.Element | null {
  if (!open) return null;
  return (
    <div className="participants-panel" role="dialog" aria-label="Participantes">
      <div className="participants-panel__header">
        <span>Participantes</span>
        <button type="button" onClick={onClose} aria-label="Fechar">×</button>
      </div>
      <ul className="participants-panel__list">
        <li>
          <span className="participants-panel__name">{selfUsername || "Anônimo"} (você)</span>
          {selfSharing && <span className="participants-panel__sharing">compartilhando</span>}
        </li>
        {[...peers.entries()].map(([id, p]) => (
          <li key={id}>
            <span className="participants-panel__name">{p.username}</span>
            {p.sharing && <span className="participants-panel__sharing">compartilhando</span>}
            <span className="participants-panel__state">{STATE_LABEL[p.state]}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/ParticipantsPanel.test.tsx`
Expected: PASS, 6 tests.

- [ ] **Step 5: Append ParticipantsPanel styles to `web/src/app.css`**

```css
/* ---------- ParticipantsPanel ---------- */

.participants-panel {
  position: fixed;
  top: 44px;
  right: 8px;
  width: 240px;
  max-height: 60vh;
  overflow-y: auto;
  background: var(--panel);
  border: 1px solid var(--line);
  border-radius: var(--radius-panel);
  z-index: 4;
}
.participants-panel__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-bottom: 1px solid var(--line);
  font-size: .85rem;
}
.participants-panel__header button { padding: 2px 8px; }
.participants-panel__list { list-style: none; display: flex; flex-direction: column; }
.participants-panel__list li {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  font-size: .8rem;
  color: var(--muted);
}
.participants-panel__name { flex: 1; color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.participants-panel__sharing { font-size: .7rem; color: var(--room-menta); }
.participants-panel__state { font-size: .7rem; }
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/ParticipantsPanel.tsx web/test/ParticipantsPanel.test.tsx web/src/app.css
git commit -m "feat(web): add ParticipantsPanel -- username/state list, opened from the people chip"
```

---

## Task 11: `views/LiveRoom.tsx`

**Files:**
- Create: `web/src/views/LiveRoom.tsx`
- Modify: `web/src/app.css` (append)
- Test: `web/test/LiveRoom.test.tsx`

**Interfaces:**
- Consumes: `useAppState` (Task 2), `useIsMobile` (Task 4), `Grid` (Task 9), `ControlsBar`
  (Task 8), `ParticipantsPanel` (Task 10), `Store` (Task 2), `SessionApi` (Task 3).
- Produces: `LiveRoomProps { store: Store; session: SessionApi; roomName: string;
  onOpenShareSetup: () => void }`, `LiveRoom(props): JSX.Element`. Consumed by `Room.tsx`
  in Task 12.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/LiveRoom.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { createStore } from "../src/state/store.js";
import { LiveRoom } from "../src/views/LiveRoom.js";
import type { SessionApi } from "../src/services/session.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    joinRoom: vi.fn(),
    retryWithPassword: vi.fn(),
    startSharing: vi.fn().mockResolvedValue(undefined),
    stopSharing: vi.fn(),
    switchSource: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    ...overrides,
  };
}

describe("LiveRoom", () => {
  it("shows the empty message when nobody is sharing", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("Ainda ninguém está transmitindo nesta sala.")).toBeInTheDocument();
  });

  it("shows the grid once someone is sharing", () => {
    const store = createStore();
    store.updatePeer("p1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
  });

  it("the people chip shows participant count and opens the panel", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("👤 1"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("mute button flips store.audioMuted", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(store.getSnapshot().audioMuted).toBe(true);
    fireEvent.click(screen.getByLabelText("Ativar áudio"));
    expect(store.getSnapshot().audioMuted).toBe(false);
  });

  it("Compartilhar calls onOpenShareSetup", () => {
    const store = createStore();
    const onOpenShareSetup = vi.fn();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={onOpenShareSetup} />);
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(onOpenShareSetup).toHaveBeenCalledTimes(1);
  });

  it("Parar calls session.stopSharing when I'm sharing", () => {
    const store = createStore();
    store.patch({ selfSharing: true, selfStream: {} as MediaStream });
    const session = fakeSession();
    render(<LiveRoom store={store} session={session} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    fireEvent.click(screen.getByText("Parar"));
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });

  it("Trocar fonte calls session.switchSource when I'm sharing", () => {
    const store = createStore();
    store.patch({ selfSharing: true, selfStream: {} as MediaStream });
    const session = fakeSession();
    render(<LiveRoom store={store} session={session} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    fireEvent.click(screen.getByText("Trocar fonte"));
    expect(session.switchSource).toHaveBeenCalledTimes(1);
  });

  it("shows the room name and a status dot", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="céu-pizza" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("céu-pizza")).toBeInTheDocument();
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/LiveRoom.test.tsx`
Expected: FAIL — module doesn't exist.

- [ ] **Step 3: Implement `web/src/views/LiveRoom.tsx`**

```tsx
// web/src/views/LiveRoom.tsx
import { useEffect, useRef, useState, type JSX } from "react";
import { useAppState } from "../state/useAppState.js";
import { useIsMobile } from "../app/useIsMobile.js";
import { Grid } from "./Grid.js";
import { ControlsBar } from "./ControlsBar.js";
import { ParticipantsPanel } from "./ParticipantsPanel.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

export interface LiveRoomProps {
  store: Store;
  session: SessionApi;
  roomName: string;
  onOpenShareSetup: () => void;
}

export function LiveRoom({ store, session, roomName, onOpenShareSetup }: LiveRoomProps): JSX.Element {
  const state = useAppState(store);
  const isMobile = useIsMobile();
  const [panelOpen, setPanelOpen] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onChange = () => setIsFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = (): void => {
    if (document.fullscreenElement) {
      void document.exitFullscreen();
    } else {
      void rootRef.current?.requestFullscreen();
    }
  };

  const sharingCount = [...state.peers.values()].filter((p) => p.sharing).length + (state.selfSharing ? 1 : 0);
  const nobodySharing = sharingCount === 0;
  const anyoneEverJoined = state.peers.size > 0;
  const participantCount = state.peers.size + 1;

  return (
    <div className="live-room" ref={rootRef}>
      <div className="live-room__topbar">
        <span className={`live-room__dot live-room__dot--${state.status}`} aria-hidden="true" />
        <span className="live-room__room-name">{roomName}</span>
      </div>
      <button type="button" className="live-room__people-chip" onClick={() => setPanelOpen(true)}>
        👤 {participantCount}
      </button>

      {nobodySharing ? (
        <p className="live-room__empty">
          {anyoneEverJoined
            ? "Ninguém está transmitindo no momento."
            : "Ainda ninguém está transmitindo nesta sala."}
        </p>
      ) : (
        <Grid peers={state.peers} selfStream={state.selfStream} selfUsername={state.username} audioMuted={state.audioMuted} />
      )}

      <ControlsBar
        isMobile={isMobile}
        selfSharing={state.selfSharing}
        audioMuted={state.audioMuted}
        isFullscreen={isFullscreen}
        onToggleMute={() => store.patch({ audioMuted: !state.audioMuted })}
        onToggleFullscreen={toggleFullscreen}
        onShare={onOpenShareSetup}
        onSwitchSource={() => void session.switchSource()}
        onStop={() => session.stopSharing()}
      />

      <ParticipantsPanel
        peers={state.peers}
        selfUsername={state.username}
        selfSharing={state.selfSharing}
        open={panelOpen}
        onClose={() => setPanelOpen(false)}
      />
    </div>
  );
}
```

- [ ] **Step 4: Run to confirm it passes**

Run: `cd web && npx vitest run test/LiveRoom.test.tsx`
Expected: PASS, 8 tests.

- [ ] **Step 5: Append LiveRoom styles to `web/src/app.css`**

```css
/* ---------- LiveRoom shell ---------- */

.live-room { position: relative; height: 100vh; overflow: hidden; }
.live-room__topbar {
  position: absolute;
  top: 0; left: 0; right: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  font-size: .8rem;
  color: var(--muted);
  background: linear-gradient(rgba(0, 0, 0, .55), transparent);
  z-index: 2;
  pointer-events: none;
}
.live-room__dot { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); flex-shrink: 0; }
.live-room__dot--online { background: var(--live); box-shadow: 0 0 0 0 rgba(255, 90, 122, .5); animation: tally-pulse 2s ease-in-out infinite; }
.live-room__dot--reconnecting { background: var(--reconnecting); }
.live-room__room-name { color: var(--text); font-weight: 600; }
@keyframes tally-pulse {
  0%, 100% { box-shadow: 0 0 0 0 rgba(255, 90, 122, .5); }
  50% { box-shadow: 0 0 0 4px rgba(255, 90, 122, 0); }
}
@media (prefers-reduced-motion: reduce) { .live-room__dot--online { animation: none; } }

.live-room__people-chip {
  position: absolute;
  top: 8px;
  right: 8px;
  padding: 5px 10px;
  border-radius: 999px;
  font-size: .8rem;
  z-index: 3;
}
.live-room__empty {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0 24px;
  text-align: center;
  color: var(--muted);
  background: #000;
}
```

- [ ] **Step 6: Typecheck**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add web/src/views/LiveRoom.tsx web/test/LiveRoom.test.tsx web/src/app.css
git commit -m "feat(web): add LiveRoom -- composes grid, controls bar, people chip, empty state"
```

---

## Task 12: `app/Room.tsx` + `app/App.tsx` + `main.tsx` (final wiring)

**Files:**
- Create: `web/src/app/Room.tsx`
- Modify: `web/src/app/App.tsx` (replace placeholder), `web/src/main.tsx` (replace
  placeholder)
- Test: `web/test/App.test.tsx`

**Interfaces:**
- Consumes: everything from Tasks 2–11.
- Produces: `Room(props: { store: Store; session: SessionApi; slug: string }): JSX.Element`,
  `App(props: { store: Store; session: SessionApi }): JSX.Element`. This is the plan's
  last file-producing task — nothing downstream depends on these.

- [ ] **Step 1: Write the failing tests**

```tsx
// web/test/App.test.tsx
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { createStore } from "../src/state/store.js";
import { App } from "../src/app/App.js";
import type { SessionApi } from "../src/services/session.js";
import { mockMatchMedia } from "./helpers/matchMedia.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    joinRoom: vi.fn(),
    retryWithPassword: vi.fn(),
    startSharing: vi.fn().mockResolvedValue(undefined),
    stopSharing: vi.fn(),
    switchSource: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    ...overrides,
  };
}

describe("App", () => {
  afterEach(() => {
    mockMatchMedia(false); // undo any test's mockMatchMedia(true) -- desktop is the default
    history.pushState(null, "", "/");
  });

  it("shows Landing at the root path", () => {
    render(<App store={createStore()} session={fakeSession()} />);
    expect(screen.getByText("vsbl")).toBeInTheDocument();
    expect(screen.getByText("Criar sala")).toBeInTheDocument();
  });

  it("Criar sala navigates to a fresh room slug and, once username is submitted, calls joinRoom", () => {
    const session = fakeSession();
    render(<App store={createStore()} session={session} />);
    fireEvent.click(screen.getByText("Criar sala"));
    expect(location.pathname).toMatch(/^\/room\/[a-z0-9-]{12}$/);
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(session.joinRoom).toHaveBeenCalledTimes(1);
  });

  it("joining an existing room by slug calls joinRoom with that exact slug", () => {
    const session = fakeSession();
    render(<App store={createStore()} session={session} />);
    fireEvent.change(screen.getByLabelText("código da sala"), { target: { value: "menta-sofa" } });
    fireEvent.click(screen.getByText("Entrar"));
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(session.joinRoom).toHaveBeenCalledWith("menta-sofa", undefined, undefined);
  });

  it("shows the share setup gate, not cancelable, once store reports a fresh owner", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    // Simulates what session.joinRoom's real room-joined handler does (Task 3).
    act(() => { store.patch({ entered: true, isOwner: true, shareSetupOpen: true, shareSetupCancelable: false }); });
    expect(screen.getByText("Configurar compartilhamento")).toBeInTheDocument();
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();
  });

  it("on mobile, even a fresh room owner never sees the share setup gate -- lands in the live room instead", () => {
    // Reproduces typing a brand-new slug into Landing's "Entrar" field on
    // mobile: the server creates that room and makes the typer its owner,
    // but mobile must never reach ShareSetupGate regardless (Global
    // Constraints: mobile is viewer-only, permanently).
    mockMatchMedia(true);
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: true, shareSetupOpen: true, shareSetupCancelable: false }); });
    expect(screen.queryByText("Configurar compartilhamento")).not.toBeInTheDocument();
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("shows the live room once entered and not mid share-setup", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("clicking Compartilhar from the live room opens a cancelable share setup gate", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(screen.getByText("Configurar compartilhamento")).toBeInTheDocument();
    expect(screen.getByText("Cancelar")).toBeInTheDocument();
  });

  it("Cancelar on a mid-session share setup returns to the live room", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    fireEvent.click(screen.getByText("Compartilhar"));
    fireEvent.click(screen.getByText("Cancelar"));
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("submitting the password form calls session.retryWithPassword", () => {
    const store = createStore();
    const session = fakeSession();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={session} />);
    act(() => { store.patch({ gateStep: "password" }); });
    fireEvent.change(screen.getByPlaceholderText("senha"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(session.retryWithPassword).toHaveBeenCalledWith("s3cr3t");
  });
});
```

- [ ] **Step 2: Run to confirm it fails**

Run: `cd web && npx vitest run test/App.test.tsx`
Expected: FAIL — `App`'s current placeholder renders only `<h1>vsbl</h1>`, no Landing
callbacks or routing.

- [ ] **Step 3: Implement `web/src/app/Room.tsx`**

```tsx
// web/src/app/Room.tsx
import { useEffect, useState, type JSX } from "react";
import { useAppState } from "../state/useAppState.js";
import { useIsMobile } from "./useIsMobile.js";
import { roomIdentity } from "../brand/room-identity.js";
import { getSavedUsername, saveUsername } from "../username.js";
import { RoomGate } from "../views/RoomGate.js";
import { ShareSetupGate } from "../views/ShareSetupGate.js";
import { LiveRoom } from "../views/LiveRoom.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

function applyAccentColor(color: ReturnType<typeof roomIdentity>["color"]): void {
  document.documentElement.style.setProperty("--accent", `var(--room-${color})`);
}

export interface RoomProps {
  store: Store;
  session: SessionApi;
  slug: string;
}

export function Room({ store, session, slug }: RoomProps): JSX.Element {
  const state = useAppState(store);
  const isMobile = useIsMobile();
  const identity = roomIdentity(slug);
  const [password] = useState(() => new URLSearchParams(location.hash.replace(/^#/, "")).get("pwd") ?? undefined);

  useEffect(() => { applyAccentColor(identity.color); }, [identity.color]);

  useEffect(() => {
    store.patch({ username: getSavedUsername() });
    // Runs once per mount, deliberately -- reading a saved default is not
    // the same as resetting it on every store change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onBeforeUnload = () => session.disconnect();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [session]);

  if (!state.entered) {
    return (
      <RoomGate
        roomName={identity.name}
        slug={slug}
        username={state.username}
        gateStep={state.gateStep}
        joining={state.joining}
        passwordError={state.passwordError}
        onSubmitUsername={(username) => {
          const trimmed = username.trim();
          saveUsername(trimmed);
          store.patch({ username: trimmed, joining: true });
          session.joinRoom(slug, password, trimmed || undefined);
        }}
        onSubmitPassword={(pw) => session.retryWithPassword(pw)}
      />
    );
  }

  // Mobile never reaches this gate, even for a fresh room owner (Global
  // Constraints: mobile is viewer-only, permanently). This matters because
  // typing an unused slug into Landing's "Entrar" field on mobile still
  // creates that room server-side and makes the typer its owner --
  // session.ts's room-joined handler doesn't know the viewport, so it sets
  // shareSetupOpen: true regardless. Checking isMobile here, not in
  // session.ts, keeps that service framework/viewport-agnostic and puts
  // the one-and-only mobile carve-out where the rest of them already live
  // (Landing, ControlsBar).
  if (state.shareSetupOpen && !isMobile) {
    return (
      <ShareSetupGate
        onStart={(quality, fps) => void session.startSharing(quality, fps)}
        onCancel={state.shareSetupCancelable ? () => store.patch({ shareSetupOpen: false }) : undefined}
      />
    );
  }

  return (
    <LiveRoom
      store={store}
      session={session}
      roomName={identity.name}
      onOpenShareSetup={() => store.patch({ shareSetupOpen: true, shareSetupCancelable: true })}
    />
  );
}
```

- [ ] **Step 4: Replace `web/src/app/App.tsx`**

```tsx
// web/src/app/App.tsx
import type { JSX } from "react";
import { useLocation } from "./useLocation.js";
import { parseRoom, genSlug } from "../ice.js";
import { Landing } from "../views/Landing.js";
import { Room } from "./Room.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

export function App({ store, session }: { store: Store; session: SessionApi }): JSX.Element {
  const { pathname, navigate } = useLocation();
  const slug = parseRoom(pathname);

  if (!slug) {
    return (
      <Landing
        onCreate={(password) => navigate(`/room/${genSlug()}`, password)}
        onJoin={(s) => navigate(`/room/${s}`)}
      />
    );
  }
  return <Room store={store} session={session} slug={slug} />;
}
```

- [ ] **Step 5: Replace `web/src/main.tsx`**

```tsx
// web/src/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore } from "./state/store.js";
import { createSession } from "./services/session.js";
import { resolveClientId } from "./client-id.js";
import { App } from "./app/App.js";

const store = createStore();
const session = createSession(store, resolveClientId());

const root = document.getElementById("app");
if (!root) throw new Error("#app not found");
createRoot(root).render(<App store={store} session={session} />);
```

- [ ] **Step 6: Run to confirm the tests pass**

Run: `cd web && npx vitest run test/App.test.tsx`
Expected: PASS, 9 tests.

- [ ] **Step 7: Run the full suite**

Run: `cd web && npm test`
Expected: every test file passes — Tasks 1–12's suites plus the five pre-existing pure
logic tests from before this plan started.

- [ ] **Step 8: Typecheck and build**

Run: `cd web && npx tsc --noEmit && npm run build`
Expected: no type errors, `dist/` builds cleanly.

- [ ] **Step 9: Commit**

```bash
git add web/src/app/Room.tsx web/src/app/App.tsx web/src/main.tsx web/test/App.test.tsx
git commit -m "feat(web): wire Room/App/main.tsx -- routing, gate/share-setup/live-room composition"
```

---

## Task 13: Manual verification + cleanup

No new source files — this task closes out spec acceptance criteria that automated tests
structurally can't reach (real `getDisplayMedia` prompts, real window resizing, real
`RTCPeerConnection` drops), and pins every Review Focus item from this plan's header.

- [ ] **Step 1: Start the stack locally**

Run: `cd signaling && npm run build && npm start` (or the project's usual dev-signaling
command) in one terminal, `cd web && npm run dev` in another.

- [ ] **Step 2: Review Focus #1 — full "criar sala" happy path**

Open the dev server URL in a real desktop browser. Click "Criar sala". Confirm: the
quality/fps gate opens automatically, accepting the real screen-share prompt lands you in
the live room with your own tile visible and muted, the room's accent color matches its
`room-identity.ts` color, the tally-light dot is animated and colored `--live`.

- [ ] **Step 3: Review Focus #1 (continued) — become a presenter mid-session**

Open the same room URL in a second browser tab as a plain viewer (don't click "Criar
sala"). Click "Compartilhar" in the floating control bar. Confirm: the same quality/fps
gate opens, this time with a working "Cancelar" button; accepting a real screen-share
prompt makes your tile appear in every open tab's grid without any tab needing to reload.

- [ ] **Step 4: Review Focus #2 — real breakpoint resize**

With a room open in a desktop browser, open devtools' responsive mode and drag the
viewport width across `640px` in both directions. Confirm: "Compartilhar"/"Trocar
fonte"/"Parar" and "Criar sala" (on the landing page) appear and disappear exactly at that
width, immediately on resize — not only on page reload.

- [ ] **Step 5: Review Focus #3 — a peer's tile clears on a real connection drop**

With two browsers in the same room and one of them sharing, disable that presenter's
network (e.g. devtools' offline throttling, or disconnecting Wi-Fi). Confirm: the viewer's
tile for that presenter disappears (not frozen on the last frame) once the
`RTCPeerConnection` actually reports `disconnected`/`failed`, and the empty-state message
reappears if nobody else is sharing.

- [ ] **Step 6: Review Focus #4 — switching source doesn't drop viewers**

While sharing to at least two viewer tabs, click "Trocar fonte", pick a different window/
screen in the browser's picker. Confirm: both viewer tabs keep playing without a visible
freeze, reconnect, or dropped audio.

- [ ] **Step 7: Review Focus #5 — deep link on a machine without the app**

On a machine (or browser profile) that does not have vsbl installed, open a room link.
Confirm: the page loads normally (no blank page, no browser error interstitial) and the
"Abrir no app" button is present and inert (clicking it does nothing harmful).

- [ ] **Step 8: Password-protected room, end to end**

Create a room with a password from one browser. Open the room link in a second, private
(no saved password) browser/profile. Confirm: the password gate appears, a wrong password
shows "senha incorreta" and lets you retry without re-entering your name, and the correct
password lands you in the live room.

- [ ] **Step 9: Mobile viewport, real device or devtools device mode**

Open a room link at a real phone-width viewport (devtools device mode is acceptable if a
physical device isn't handy). Confirm: "Criar sala" is absent from the landing page,
"Compartilhar"/"Trocar fonte"/"Parar" are absent from the control bar even while another
participant is sharing, the grid stacks to one column and scrolls, and mute/fullscreen
still work.

- [ ] **Step 10: Confirm nothing outside `web/` broke**

Run: `cd desktop && node node_modules/typescript/bin/tsc --noEmit` (desktop's own
typecheck — it imports several `web/src/*` modules by relative path; this plan didn't
touch any of them, but confirm regardless) and `npm test` in `desktop/`.
Expected: both pass unchanged.

- [ ] **Step 11: Final full-repo check**

Run: `cd web && npm test && npx tsc --noEmit && npm run build`
Expected: everything green, `web/dist/` produced.

- [ ] **Step 12: Commit anything left uncommitted**

```bash
git status
# If everything from Tasks 1-12 is already committed, this step is a no-op.
# Otherwise stage and commit whatever manual-verification fixups came up above.
```
