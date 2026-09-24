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
