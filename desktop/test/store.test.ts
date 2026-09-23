// desktop/test/store.test.ts
import { describe, it, expect, vi } from "vitest";
import { createStore, worstPeerHealth, DEFAULT_STATE } from "../renderer/state/store.js";

describe("createStore", () => {
  it("starts from DEFAULT_STATE", () => {
    const store = createStore();
    expect(store.getSnapshot()).toEqual(DEFAULT_STATE);
  });

  it("patch() replaces only the given fields and notifies subscribers", () => {
    const store = createStore();
    const listener = vi.fn();
    store.subscribe(listener);
    store.patch({ roomPhase: "in-room", mode: "expanded" });
    expect(store.getSnapshot().roomPhase).toBe("in-room");
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(store.getSnapshot().slug).toBe(DEFAULT_STATE.slug); // untouched
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("patch() produces a new snapshot reference each time", () => {
    const store = createStore();
    const before = store.getSnapshot();
    store.patch({ roomPhase: "in-room" });
    expect(store.getSnapshot()).not.toBe(before);
  });

  it("unsubscribe stops further notifications", () => {
    const store = createStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    unsubscribe();
    store.patch({ roomPhase: "in-room" });
    expect(listener).not.toHaveBeenCalled();
  });

  it("updatePeer() adds a new peer with sensible defaults for omitted fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: true, username: "Ana" });
    const entry = store.getSnapshot().peers.get("peer-1");
    expect(entry).toEqual({
      isOwner: true,
      sharing: false,
      username: "Ana",
      state: "new",
      metrics: { rttMs: null, fps: null, limitation: null },
      health: "connecting",
      stream: null,
    });
  });

  it("updatePeer() merges into an existing entry without dropping other fields", () => {
    const store = createStore();
    store.updatePeer("peer-1", { isOwner: false, username: "Bruno" });
    store.updatePeer("peer-1", { sharing: true, health: "good" });
    const entry = store.getSnapshot().peers.get("peer-1")!;
    expect(entry.username).toBe("Bruno");
    expect(entry.sharing).toBe(true);
    expect(entry.health).toBe("good");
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

describe("worstPeerHealth", () => {
  it("returns null with no peers", () => {
    expect(worstPeerHealth(new Map())).toBeNull();
  });

  it("returns the single worst health across peers", () => {
    const store = createStore();
    store.updatePeer("a", { health: "good" });
    store.updatePeer("b", { health: "weak" });
    store.updatePeer("c", { health: "connecting" });
    expect(worstPeerHealth(store.getSnapshot().peers)).toBe("weak");
  });
});
