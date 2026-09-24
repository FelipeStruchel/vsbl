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
