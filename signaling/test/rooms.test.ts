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
});
