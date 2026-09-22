import { describe, it, expect } from "vitest";
import { RoomRegistry } from "../src/rooms.js";

describe("RoomRegistry", () => {
  it("makes the first joiner the host", () => {
    const r = new RoomRegistry();
    expect(r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
  });

  it("makes later joiners viewers", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    expect(r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });

  it("is idempotent for a repeated join", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    expect(r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
    expect(r.peers("game-room")).toHaveLength(1);
  });

  it("lists peers in a room", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    r.join("game-room", "b");
    expect(r.peers("game-room").map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  it("removes a peer on leave and reports its room", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    r.join("game-room", "b");
    expect(r.leave("b")).toEqual({ slug: "game-room", peer: { id: "b", isHost: false } });
    expect(r.peers("game-room").map((p) => p.id)).toEqual(["a"]);
  });

  it("drops the room when the last peer leaves", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    r.leave("a");
    expect(r.peers("game-room")).toEqual([]);
    expect(r.roomOf("a")).toBeUndefined();
  });

  it("returns null when an unknown peer leaves", () => {
    const r = new RoomRegistry();
    expect(r.leave("ghost")).toBeNull();
  });

  it("sameRoom is true only for co-located known peers", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    r.join("game-room", "b");
    r.join("other-room", "c");
    expect(r.sameRoom("a", "b")).toBe(true);
    expect(r.sameRoom("a", "c")).toBe(false);
    expect(r.sameRoom("a", "ghost")).toBe(false);
  });

  it("keeps rooms isolated", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    r.join("other-room", "b");
    expect(r.peers("game-room").map((p) => p.id)).toEqual(["a"]);
    expect(r.peers("other-room").map((p) => p.id)).toEqual(["b"]);
    expect(r.join("other-room", "b").isHost).toBe(true);
  });

  it("sets a room's password from whoever creates it", () => {
    const r = new RoomRegistry();
    expect(r.join("game-room", "a", "secret")).toEqual({ id: "a", isHost: true });
    expect(r.join("game-room", "b")).toEqual({ error: "password-required" });
    expect(r.join("game-room", "b", "wrong")).toEqual({ error: "password-incorrect" });
    expect(r.join("game-room", "b", "secret")).toEqual({ id: "b", isHost: false });
  });

  it("a room created without a password stays open", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a");
    expect(r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });

  it("a password supplied by the second joiner does not retroactively protect the room", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a"); // room created open, no password
    expect(r.join("game-room", "b", "whatever")).toEqual({ id: "b", isHost: false });
  });

  it("an existing member re-joining bypasses the password check", () => {
    const r = new RoomRegistry();
    r.join("game-room", "a", "secret");
    expect(r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
  });

  it("a reconnecting host keeps host status under a new peer id, even with a viewer still present", () => {
    // Regression: peerId is a socket.io socket.id, which changes on every
    // reconnect. Electing the host by "first join / room.peers.size === 0"
    // meant the returning host lost host status the instant any other peer
    // was still in the room -- a coin-flip on every network blip. clientId
    // is stable across reconnects (generated once per Signaling instance),
    // so role is decided by identity, not by arrival order.
    const r = new RoomRegistry();
    r.join("game-room", "host-old", undefined, "host-client");
    r.join("game-room", "viewer-1", undefined, "viewer-client");
    r.leave("host-old"); // host's socket drops (network blip), viewer stays
    expect(r.join("game-room", "host-new", undefined, "host-client")).toEqual({
      id: "host-new",
      isHost: true,
    });
  });

  it("a reconnecting viewer does not accidentally become host", () => {
    const r = new RoomRegistry();
    r.join("game-room", "host-1", undefined, "host-client");
    r.join("game-room", "viewer-old", undefined, "viewer-client");
    r.leave("viewer-old");
    expect(r.join("game-room", "viewer-new", undefined, "viewer-client")).toEqual({
      id: "viewer-new",
      isHost: false,
    });
  });

  it("without a clientId, falls back to the peer id as identity", () => {
    const r = new RoomRegistry();
    expect(r.join("game-room", "a")).toEqual({ id: "a", isHost: true });
    expect(r.join("game-room", "b")).toEqual({ id: "b", isHost: false });
  });
});
