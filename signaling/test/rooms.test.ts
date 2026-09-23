import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { RoomRegistry } from "../src/rooms.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const pool = getTestPool();

beforeAll(async () => {
  await migrate(pool);
});
beforeEach(async () => {
  await resetDb(pool);
});

describe("RoomRegistry", () => {
  it("makes the first joiner the host", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true, roomCreated: true });
  });

  it("makes later joiners viewers", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false, roomCreated: false });
  });

  it("is idempotent for a repeated join", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true, roomCreated: true });
    expect(await r.peers("game-room")).toHaveLength(1);
  });

  it("lists peers in a room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  it("removes a peer on leave and reports its room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect(await r.leave("b")).toEqual({ slug: "game-room", peer: { id: "b", isHost: false } });
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
  });

  it("keeps the room row (with empty_since set) instead of deleting it when the last peer leaves", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.leave("a");
    expect(await r.peers("game-room")).toEqual([]);
    expect(await r.roomOf("a")).toBeUndefined();
    const { rows } = await pool.query("SELECT empty_since FROM rooms WHERE slug = $1", ["game-room"]);
    expect(rows[0].empty_since).not.toBeNull();
  });

  it("returns null when an unknown peer leaves", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.leave("ghost")).toBeNull();
  });

  it("sameRoom is true only for co-located known peers", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    await r.join("other-room", "c");
    expect(await r.sameRoom("a", "b")).toBe(true);
    expect(await r.sameRoom("a", "c")).toBe(false);
    expect(await r.sameRoom("a", "ghost")).toBe(false);
  });

  it("keeps rooms isolated", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("other-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
    expect((await r.peers("other-room")).map((p) => p.id)).toEqual(["b"]);
    expect((await r.join("other-room", "b")).isHost).toBe(true);
  });

  it("sets a room's password from whoever creates it", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a", "secret")).toEqual({ id: "a", isHost: true, roomCreated: true });
    expect(await r.join("game-room", "b")).toEqual({ error: "password-required" });
    expect(await r.join("game-room", "b", "wrong")).toEqual({ error: "password-incorrect" });
    expect(await r.join("game-room", "b", "secret")).toEqual({ id: "b", isHost: false, roomCreated: false });
  });

  it("a room created without a password stays open", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false, roomCreated: false });
  });

  it("a password supplied by the second joiner does not retroactively protect the room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b", "whatever")).toEqual({ id: "b", isHost: false, roomCreated: false });
  });

  it("an existing member re-joining bypasses the password check", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", "secret");
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true, roomCreated: true });
  });

  it("a reconnecting host keeps host status under a new peer id, even with a viewer still present", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "host-old", undefined, "host-client");
    await r.join("game-room", "viewer-1", undefined, "viewer-client");
    await r.leave("host-old");
    expect(await r.join("game-room", "host-new", undefined, "host-client")).toEqual({
      id: "host-new",
      isHost: true,
      roomCreated: false,
    });
  });

  it("a reconnecting viewer does not accidentally become host", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "host-1", undefined, "host-client");
    await r.join("game-room", "viewer-old", undefined, "viewer-client");
    await r.leave("viewer-old");
    expect(await r.join("game-room", "viewer-new", undefined, "viewer-client")).toEqual({
      id: "viewer-new",
      isHost: false,
      roomCreated: false,
    });
  });

  it("without a clientId, falls back to an anonymous one-shot identity", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({ id: "a", isHost: true, roomCreated: true });
    expect(await r.join("game-room", "b")).toEqual({ id: "b", isHost: false, roomCreated: false });
  });

  it("presenter status survives across RoomRegistry instances (e.g. a signaling process restart)", async () => {
    const r1 = new RoomRegistry(pool);
    await r1.join("game-room", "host-old", undefined, "host-client");
    await r1.leave("host-old");

    const r2 = new RoomRegistry(pool); // fresh instance, same pool -- simulates a server restart
    expect(await r2.join("game-room", "host-new", undefined, "host-client")).toEqual({
      id: "host-new",
      isHost: true,
      roomCreated: false,
    });
  });

  it("grants an extra presenter in an existing room only when asPresenter is true", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "host-client");
    expect(await r.join("game-room", "b", undefined, "second-client", false)).toEqual({
      id: "b",
      isHost: false,
      roomCreated: false,
    });
    expect(await r.join("game-room", "c", undefined, "third-client", true)).toEqual({
      id: "c",
      isHost: true,
      roomCreated: false,
    });
  });

  it("never grants a viewer session a room_presenters row", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "host-client");
    await r.join("game-room", "b", undefined, "viewer-client"); // no asPresenter
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM room_presenters");
    expect(rows[0].n).toBe(1);
  });
});
