import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { io as ioc, type Socket } from "socket.io-client";
import { createApp } from "../src/app.js";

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

beforeEach(async () => {
  ({ httpServer } = createApp({ turnSecret: "s", turnHost: "turn.example", turnTtlSeconds: 100 }));
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await new Promise<void>((r) => httpServer.close(() => r()));
});

describe("signaling server", () => {
  it("assigns host to the first joiner and viewer to the next", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    const aj = await once<any>(a, "room-joined");
    expect(aj.isHost).toBe(true);
    expect(aj.peers).toEqual([]);

    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const bj = await once<any>(b, "room-joined");
    expect(bj.isHost).toBe(false);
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

  it("notifies existing peers when a new peer joins", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room" });
    const evt = await once<any>(a, "peer-joined");
    expect(evt.id).toBe(b.id);
    expect(evt.isHost).toBe(false);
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
    expect(bj.isHost).toBe(false);
  });

  it("does not add a rejected joiner to the room's peer list", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "locked-room-2", password: "hunter2" });
    const aj = await once<any>(a, "room-joined");

    const b = await connect();
    b.emit("join-room", { slug: "locked-room-2" });
    await once(b, "error-msg");

    // A fresh peer joining right after must still see only "a" -- the
    // rejected attempt from b must not have been counted as a member.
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
    expect(bj.isHost).toBe(true);
    expect(bj.peers).toEqual([]);
    expect((await left).id).toBe(bId);

    // empty room-one out, then a fresh joiner must own it and see nobody
    a.emit("join-room", { slug: "room-three" });
    await once(a, "room-joined");
    const c = await connect();
    c.emit("join-room", { slug: "room-one" });
    const cj = await once<any>(c, "room-joined");
    expect(cj.isHost).toBe(true);
    expect(cj.peers).toEqual([]);
  });

  it("a host reconnecting with a new socket keeps host status if a viewer is still around", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "game-room", clientId: "host-client" });
    await once(a, "room-joined");
    const b = await connect();
    b.emit("join-room", { slug: "game-room", clientId: "viewer-client" });
    await once(b, "room-joined");
    await once(a, "peer-joined");

    a.disconnect(); // simulates the host's network dropping
    await once(b, "peer-left");

    const aReconnected = await connect(); // new socket, same clientId
    aReconnected.emit("join-room", { slug: "game-room", clientId: "host-client" });
    const aj = await once<any>(aReconnected, "room-joined");
    expect(aj.isHost).toBe(true);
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
    expect(bj.isHost).toBe(false);
    expect(bj.peers.map((p: any) => p.id)).toEqual([aj.selfId]);
    await new Promise((r) => setTimeout(r, 50));
    expect(reannounced).toBe(false);
  });
});
