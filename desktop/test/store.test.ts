// desktop/test/store.test.ts
import { describe, it, expect, vi } from "vitest";
import { createStore, worstViewerHealth, DEFAULT_STATE } from "../renderer/state/store.js";

describe("createStore", () => {
  it("starts from DEFAULT_STATE", () => {
    const store = createStore();
    expect(store.getSnapshot()).toEqual(DEFAULT_STATE);
  });

  it("patch() replaces only the given fields and notifies subscribers", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.patch({ phase: "live", mode: "compact" });
    expect(store.getSnapshot().phase).toBe("live");
    expect(store.getSnapshot().mode).toBe("compact");
    expect(store.getSnapshot().slug).toBe(DEFAULT_STATE.slug); // untouched
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("patch() produces a new snapshot reference each time", () => {
    const store = createStore();
    const before = store.getSnapshot();
    store.patch({ phase: "live" });
    expect(store.getSnapshot()).not.toBe(before);
  });

  it("unsubscribe stops further notifications", () => {
    const store = createStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.patch({ phase: "live" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("updateViewer() adds a new viewer with sensible defaults for omitted fields", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    const entry = store.getSnapshot().viewers.get("peer-1");
    expect(entry).toEqual({
      state: "connected",
      metrics: { rttMs: null, fps: null, limitation: null },
      health: "connecting",
    });
  });

  it("updateViewer() merges into an existing entry without dropping other fields", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected", health: "good" });
    store.updateViewer("peer-1", { metrics: { rttMs: 20, fps: 30, limitation: "none" } });
    const entry = store.getSnapshot().viewers.get("peer-1")!;
    expect(entry.state).toBe("connected");
    expect(entry.health).toBe("good");
    expect(entry.metrics.rttMs).toBe(20);
  });

  it("removeViewer() drops the entry and is a no-op when absent", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    store.removeViewer("peer-1");
    expect(store.getSnapshot().viewers.has("peer-1")).toBe(false);
    const before = store.getSnapshot();
    store.removeViewer("peer-1"); // already gone
    expect(store.getSnapshot()).toBe(before); // no spurious notify/snapshot change
  });

  it("clearViewers() empties the map and is a no-op when already empty", () => {
    const store = createStore();
    store.updateViewer("peer-1", { state: "connected" });
    store.updateViewer("peer-2", { state: "connected" });
    store.clearViewers();
    expect(store.getSnapshot().viewers.size).toBe(0);
    const before = store.getSnapshot();
    store.clearViewers();
    expect(store.getSnapshot()).toBe(before);
  });
});

describe("worstViewerHealth", () => {
  it("returns null for no viewers", () => {
    expect(worstViewerHealth(new Map())).toBeNull();
  });

  it("ranks bad > weak > connecting > good", () => {
    const metrics = { rttMs: null, fps: null, limitation: null };
    const viewers = new Map([
      ["a", { state: "connected" as const, metrics, health: "good" as const }],
      ["b", { state: "connected" as const, metrics, health: "weak" as const }],
      ["c", { state: "connecting" as const, metrics, health: "connecting" as const }],
    ]);
    expect(worstViewerHealth(viewers)).toBe("weak");
    viewers.set("d", { state: "failed", metrics, health: "bad" });
    expect(worstViewerHealth(viewers)).toBe("bad");
  });
});
