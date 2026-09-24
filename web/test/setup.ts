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
