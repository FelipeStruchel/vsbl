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
  it("the first joiner of a new room is its owner", async () => {
    const r = new RoomRegistry(pool);
    expect(await r.join("game-room", "a")).toEqual({
      id: "a",
      isOwner: true,
      sharing: false,
      username: "Anônimo",
      roomCreated: true,
    });
  });

  it("later joiners are not the owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect(await r.join("game-room", "b")).toEqual({
      id: "b",
      isOwner: false,
      sharing: false,
      username: "Anônimo",
      roomCreated: false,
    });
  });

  it("is idempotent for a repeated join, keeping the original owner/sharing/username", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, undefined, "Ana");
    await r.startSharing("a");
    expect(await r.join("game-room", "a")).toEqual({
      id: "a",
      isOwner: true,
      sharing: true,
      username: "Ana",
      roomCreated: true,
    });
    expect(await r.peers("game-room")).toHaveLength(1);
  });

  it("lists peers in a room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id).sort()).toEqual(["a", "b"]);
  });

  it("removes a peer on leave and reports its room and last-known sharing state", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("game-room", "b");
    await r.startSharing("b");
    expect(await r.leave("b")).toEqual({
      slug: "game-room",
      peer: { id: "b", isOwner: false, sharing: true, username: "Anônimo" },
    });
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

  it("keeps rooms isolated -- a peer id reused in a different room is its own new owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    await r.join("other-room", "b");
    expect((await r.peers("game-room")).map((p) => p.id)).toEqual(["a"]);
    expect((await r.peers("other-room")).map((p) => p.id)).toEqual(["b"]);
    expect((await r.join("other-room", "b")).isOwner).toBe(true);
  });

  it("sets a room's password from whoever creates it", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a", "secret")) as any).toMatchObject({ id: "a", isOwner: true });
    expect(await r.join("game-room", "b")).toEqual({ error: "password-required" });
    expect(await r.join("game-room", "b", "wrong")).toEqual({ error: "password-incorrect" });
    expect((await r.join("game-room", "b", "secret")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("a password supplied by the second joiner does not retroactively protect the room", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a");
    expect((await r.join("game-room", "b", "whatever")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("an existing member re-joining bypasses the password check and keeps ownership", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", "secret");
    expect((await r.join("game-room", "a")) as any).toMatchObject({ id: "a", isOwner: true });
  });

  it("a reconnecting owner keeps ownership under a new peer id, even with another peer still present", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "owner-old", undefined, "owner-client");
    await r.join("game-room", "other-1", undefined, "other-client");
    await r.leave("owner-old");
    expect((await r.join("game-room", "owner-new", undefined, "owner-client")) as any).toMatchObject({
      id: "owner-new",
      isOwner: true,
      roomCreated: false,
    });
  });

  it("a reconnecting non-owner does not accidentally become owner", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "owner-1", undefined, "owner-client");
    await r.join("game-room", "other-old", undefined, "other-client");
    await r.leave("other-old");
    expect((await r.join("game-room", "other-new", undefined, "other-client")) as any).toMatchObject({
      id: "other-new",
      isOwner: false,
    });
  });

  it("without a clientId, falls back to an anonymous one-shot identity", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a")) as any).toMatchObject({ id: "a", isOwner: true });
    expect((await r.join("game-room", "b")) as any).toMatchObject({ id: "b", isOwner: false });
  });

  it("ownership survives across RoomRegistry instances (e.g. a signaling process restart)", async () => {
    const r1 = new RoomRegistry(pool);
    await r1.join("game-room", "owner-old", undefined, "owner-client");
    await r1.leave("owner-old");

    const r2 = new RoomRegistry(pool); // fresh instance, same pool -- simulates a server restart
    expect((await r2.join("game-room", "owner-new", undefined, "owner-client")) as any).toMatchObject({
      id: "owner-new",
      isOwner: true,
      roomCreated: false,
    });
  });

  it("any connected peer can start and stop sharing, with no permission check", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a", undefined, "owner-client");
    await r.join("game-room", "b", undefined, "other-client"); // not the owner
    await r.startSharing("b");
    expect((await r.peers("game-room")).find((p) => p.id === "b")?.sharing).toBe(true);
    await r.stopSharing("b");
    expect((await r.peers("game-room")).find((p) => p.id === "b")?.sharing).toBe(false);
  });

  it("startSharing/stopSharing on an unknown peer id is a no-op, not an error", async () => {
    const r = new RoomRegistry(pool);
    await expect(r.startSharing("ghost")).resolves.toBeUndefined();
    await expect(r.stopSharing("ghost")).resolves.toBeUndefined();
  });

  it("username: provided value is trimmed, capped at 32 chars, and persisted across reconnects", async () => {
    const r = new RoomRegistry(pool);
    const longName = "x".repeat(50);
    await r.join("game-room", "a-old", undefined, "same-client", `  ${longName}  `);
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client")) as any;
    expect(rejoined.username).toBe(longName.slice(0, 32));
  });

  it("username: omitting it on a later join does not erase a previously saved one", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a-old", undefined, "same-client", "Ana");
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client")) as any; // no username this time
    expect(rejoined.username).toBe("Ana");
  });

  it("username: falls back to Anônimo when never set", async () => {
    const r = new RoomRegistry(pool);
    expect((await r.join("game-room", "a")) as any).toMatchObject({ username: "Anônimo" });
  });

  it("username: an explicit change on a later join overwrites the saved one", async () => {
    const r = new RoomRegistry(pool);
    await r.join("game-room", "a-old", undefined, "same-client", "Ana");
    await r.leave("a-old");
    const rejoined = (await r.join("game-room", "a-new", undefined, "same-client", "Ana Nova")) as any;
    expect(rejoined.username).toBe("Ana Nova");
  });
});
