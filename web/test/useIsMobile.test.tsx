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
