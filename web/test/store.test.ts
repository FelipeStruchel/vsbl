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
