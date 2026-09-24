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
