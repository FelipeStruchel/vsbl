import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { io as ioc, type Socket } from "socket.io-client";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const pool = getTestPool();
let httpServer: HttpServer;
let url: string;
const clients: Socket[] = [];

function connect(): Promise<Socket> {
  const s = ioc(url, { path: "/socket.io/", transports: ["websocket"], forceNew: true });
  clients.push(s);
  return new Promise((resolve) => s.on("connect", () => resolve(s)));
}
function once<T>(s: Socket, ev: string): Promise<T> {
  return new Promise((resolve) => s.once(ev, resolve as (v: unknown) => void));
}

beforeAll(async () => {
  await migrate(pool);
});

beforeEach(async () => {
  await resetDb(pool);
  ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100, pool }));
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await new Promise<void>((r) => httpServer.close(() => r()));
});

describe("signaling server", () => {
  it("the first joiner is the room's owner; the second is not", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.isOwner).toBe(true);
    expect(aj.peers).toEqual([]);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
  });

  it("includes credentialed ICE servers in room-joined", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const j = await once<any>(a, "room-joined");
    expect(j.iceServers[0].urls).toBe("stun:turn.example:3478");
    expect(j.iceServers[1].username).toMatch(/^\d+$/);
    expect(typeof j.iceServers[1].credential).toBe("string");
  });

  it("notifies existing peers when a new peer joins, including their owner/sharing/username", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", username: "Bruno" });
    const evt = await once<any>(a, "peer-joined");
    expect(evt).toEqual({ id: b.id, isOwner: false, sharing: false, username: "Bruno" });
  });

  it("relays a signal only to the addressed peer", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");

    const got = once<any>(b, "signal");
    a.emit("signal", { to: bj.selfId, data: { hello: 1 } });
    expect(await got).toEqual({ from: aj.selfId, data: { hello: 1 } });
  });

  it("does not relay a signal across rooms", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-two" });
    const cj = await once<any>(c, "room-joined");

    let leaked = false;
    c.on("signal", () => { leaked = true; });
    a.emit("signal", { to: cj.selfId, data: { x: 1 } });
    await new Promise((r) => setTimeout(r, 100));
    expect(leaked).toBe(false);
  });

  it("emits peer-left when a peer disconnects", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(a, "peer-joined");

    const bId = b.id; // socket.io-client clears .id synchronously inside disconnect()
    const left = once<any>(a, "peer-left");
    b.disconnect();
    expect((await left).id).toBe(bId);
  });

  it("rejects an invalid slug", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "no" });
    const err = await once<any>(a, "error-msg");
    expect(err.code).toBe("bad-slug");
  });

  it("rejects a viewer without the room's password, then admits them with it", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room", password: "hunter2" });
    await once(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room" });
    const err = await once<any>(b, "error-msg");
    expect(err.code).toBe("password-required");

    b.emit("join-room", { slug: "locked-room", password: "wrong" });
    const err2 = await once<any>(b, "error-msg");
    expect(err2.code).toBe("password-incorrect");

    b.emit("join-room", { slug: "locked-room", password: "hunter2" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
  });

  it("does not add a rejected joiner to the room's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const aj = await once<any>(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room-2" });
    await once(b, "error-msg");

    const c = await connect();
    c.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
  });

  it("moves a switching socket out of its previous room", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "room-one" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    const bId = b.id;
    const left = once<any>(a, "peer-left");
    b.emit("join-room", { slug: "room-two" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true);
    expect(bj.peers).toEqual([]);
    expect((await left).id).toBe(bId);

    // room-one is now empty, but persisted rooms don't reset instantly (spec
    // 2 §4.2) -- a fresh anonymous joiner lands as a non-owner of the
    // still-existing room, not as the owner of a freshly recreated one.
    a.emit("join-room", { slug: "room-three" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-one" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.isOwner).toBe(false);
    expect(cj.peers).toEqual([]);
  });

  it("an owner reconnecting with a new socket keeps ownership if another peer is still around", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "other-client" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    a.disconnect(); // simulates the owner's network dropping
    await once(b, "peer-left");

    const aReconnected = await connect(); // new socket, same clientId
    aReconnected.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isOwner).toBe(true);
  });

  it("re-sends room-joined on a same-slug re-join without re-announcing the peer", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    let reannounced = false;
    a.on("peer-joined", () => { reannounced = true; });

    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
    await new Promise((r) => setTimeout(r, 50));
    expect(reannounced).toBe(false);
  });

  it("ownership survives a signaling process restart (new createApp, same pool)", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    await new Promise<void>((r) => httpServer.close(() => r()));

    ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100, pool }));
    await new Promise<void>((r) => httpServer.listen(0, r));
    url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;

    const aReconnected = await connect();
    aReconnected.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isOwner).toBe(true);
  });

  it("a leaving room is removed only once the reaper's TTL has actually elapsed", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "owner-client" });
    await once(a, "room-joined");
    a.disconnect();
    await new Promise((r) => setTimeout(r, 50));

    await pool.query("UPDATE rooms SET empty_since = now() - interval '6 minutes' WHERE slug = $1", ["game-room"]);
    await pool.query(
      "DELETE FROM rooms WHERE empty_since IS NOT NULL AND empty_since < now() - interval '5 minutes'",
    );

    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "owner-client" }); // same clientId as before
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true); // new room, first joiner -- not "reconnected" to the old one
    expect(bj.peers).toEqual([]);
  });

  it("room-joined reports roomCreated: true for a brand-new room and false when joining an existing one", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.roomCreated).toBe(true);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.roomCreated).toBe(false);
  });

  it("does not crash the process when a transient DB error occurs during join-room", async () => {
    const a = await connect();
    const originalQuery = pool.query.bind(pool);
    let failedOnce = false;
    (pool as any).query = (...args: any[]) => {
      if (!failedOnce) {
        failedOnce = true;
        return Promise.reject(new Error("simulated transient DB error"));
      }
      return originalQuery(...args);
    };
    a.emit("join-room", { slug: "game-room" });
    const err = await once<any>(a, "error-msg");
    expect(err.code).toBe("server-error");
    (pool as any).query = originalQuery;

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isOwner).toBe(true);
  });

  it("username: sent on join-room, echoed back and shown to others", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", username: "  Ana  " });
    const aj = await once<any>(a, "room-joined");
    expect(aj.username).toBe("Ana");

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.peers[0]).toMatchObject({ id: aj.selfId, username: "Ana" });
  });

  it("username: falls back to Anônimo when never provided", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.username).toBe("Anônimo");
  });

  it("any connected peer can start-sharing/stop-sharing, with no permission check", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect(); // not the owner
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");

    const sharing = once<any>(a, "peer-sharing");
    b.emit("start-sharing");
    expect((await sharing).id).toBe(b.id);

    const stopped = once<any>(a, "peer-stopped-sharing");
    b.emit("stop-sharing");
    expect((await stopped).id).toBe(b.id);
  });

  it("a newcomer sees who's already sharing in room-joined's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    a.emit("start-sharing");
    await new Promise((r) => setTimeout(r, 50)); // let the server apply it

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.peers[0]).toMatchObject({ id: a.id, sharing: true });
  });

  it("disconnecting while sharing emits peer-stopped-sharing in addition to peer-left", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    b.emit("start-sharing");
    await once(a, "peer-sharing");

    const bId = b.id; // socket.io-client clears .id synchronously inside disconnect()
    const stopped = once<any>(a, "peer-stopped-sharing");
    const left = once<any>(a, "peer-left");
    b.disconnect();
    expect((await stopped).id).toBe(bId);
    expect((await left).id).toBe(bId);
  });

  it("disconnecting while NOT sharing emits only peer-left, not peer-stopped-sharing", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    let stoppedSeen = false;
    a.on("peer-stopped-sharing", () => { stoppedSeen = true; });
    const left = once<any>(a, "peer-left");
    b.disconnect();
    await left;
    await new Promise((r) => setTimeout(r, 50));
    expect(stoppedSeen).toBe(false);
  });

  it("switching rooms while sharing announces peer-stopped-sharing to the old room", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "room-one" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "room-one" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    b.emit("start-sharing");
    await once(a, "peer-sharing");

    const stopped = once<any>(a, "peer-stopped-sharing");
    b.emit("join-room", { slug: "room-two" });
    expect((await stopped).id).toBe(b.id);
  });
});
