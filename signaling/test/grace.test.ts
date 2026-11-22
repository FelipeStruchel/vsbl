import { describe, it, expect, beforeAll, beforeEach, afterEach } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server as HttpServer } from "node:http";
import { io as ioc, type Socket } from "socket.io-client";
import { createApp } from "../src/app.js";
import { migrate } from "../src/db.js";
import { getTestPool, resetDb } from "./db-test-helper.js";

const GRACE = 400;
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Abnormal drop: the transport dies without a socket.io disconnect packet. */
function drop(s: Socket): void {
  s.io.engine.close();
}

beforeAll(async () => {
  await migrate(pool);
});
beforeEach(async () => {
  await resetDb(pool);
  ({ httpServer } = createApp({ turnSecret: "s", turnHost: "t.example", turnTtlSeconds: 100, pool, peerGraceMs: GRACE }));
  await new Promise<void>((r) => httpServer.listen(0, r));
  url = `http://localhost:${(httpServer.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) c.disconnect();
  await new Promise<void>((r) => httpServer.close(() => r()));
});

/** host (resume-capable, sharing) + viewer in one room. */
async function setup(slug = "grace-room") {
  const host = await connect();
  host.emit("join-room", { slug, clientId: "host-client", resume: true });
  const hj = await once<any>(host, "room-joined");
  expect(typeof hj.resumeToken).toBe("string");
  host.emit("start-sharing");
  const viewer = await connect();
  viewer.emit("join-room", { slug, clientId: "viewer-client" });
  const vj = await once<any>(viewer, "room-joined");
  await once(host, "peer-joined");
  const events: string[] = [];
  for (const ev of ["peer-left", "peer-joined", "peer-stopped-sharing"]) viewer.on(ev, (m) => events.push(`${ev}:${m.id}`));
  return { host, viewer, hostToken: hj.resumeToken as string, hostId: hj.selfId as string, viewerId: vj.selfId as string, events, slug };
}

describe("resume token (takeover authorisation)", () => {
  it("a join with only slug + the victim's clientId + resume:true does NOT take over a password room peer", async () => {
    const host = await connect();
    host.emit("join-room", { slug: "secret-room", password: "pw", clientId: "host-client", resume: true });
    const hj = await once<any>(host, "room-joined");
    const attacker = await connect();
    attacker.emit("join-room", { slug: "secret-room", clientId: "host-client", resume: true });
    const err = await once<any>(attacker, "error-msg");
    expect(err.code).toBe("password-required");
    await sleep(50);
    expect(host.connected).toBe(true); // victim not kicked
    expect(hj.selfId).toBeTruthy();
  });

  it("a wrong or missing resumeToken does not take over, even with the right password", async () => {
    const host = await connect();
    host.emit("join-room", { slug: "secret-room", password: "pw", clientId: "host-client", resume: true });
    const hj = await once<any>(host, "room-joined");
    for (const resumeToken of [undefined, "nope"]) {
      const other = await connect();
      other.emit("join-room", { slug: "secret-room", password: "pw", clientId: "host-client", resume: true, resumeToken });
      const oj = await once<any>(other, "room-joined");
      expect(oj.selfId).not.toBe(hj.selfId);
      expect(oj.resumeToken).not.toBe(hj.resumeToken);
    }
    expect(host.connected).toBe(true);
  });

  it("the legitimate token resumes a password room peer without sending the password", async () => {
    const host = await connect();
    host.emit("join-room", { slug: "secret-room", password: "pw", clientId: "host-client", resume: true });
    const hj = await once<any>(host, "room-joined");
    drop(host);
    const h2 = await connect();
    h2.emit("join-room", { slug: "secret-room", clientId: "host-client", resume: true, resumeToken: hj.resumeToken });
    const j2 = await once<any>(h2, "room-joined");
    expect(j2.selfId).toBe(hj.selfId);
    expect(j2.resumeToken).toBe(hj.resumeToken);
  });
});

describe("peer grace period on abnormal disconnect", () => {
  it("a drop shorter than the grace never reaches viewers, and signaling keeps relaying both ways", async () => {
    const { hostToken, host, viewer, hostId, viewerId, events, slug } = await setup();
    drop(host);
    await sleep(100);

    const host2 = await connect();
    host2.emit("join-room", { slug, clientId: "host-client", resume: true, resumeToken: hostToken });
    const hj2 = await once<any>(host2, "room-joined");
    expect(hj2.selfId).toBe(hostId); // stable id
    expect(hj2.peers.map((p: any) => p.id)).toEqual([viewerId]);
    expect(hj2.isOwner).toBe(true);
    expect(hj2.iceServers.length).toBeGreaterThan(0);

    const toHost = once<any>(host2, "signal");
    viewer.emit("signal", { to: hostId, data: { n: 1 } });
    expect(await toHost).toEqual({ from: viewerId, data: { n: 1 } });
    const toViewer = once<any>(viewer, "signal");
    host2.emit("signal", { to: viewerId, data: { n: 2 } });
    expect(await toViewer).toEqual({ from: hostId, data: { n: 2 } });

    await sleep(GRACE + 200); // the cancelled timer must not fire later
    expect(events).toEqual([]);
  });

  it("a drop longer than the grace emits peer-stopped-sharing + peer-left after it", async () => {
    const { host, viewer, hostId, events } = await setup();
    const left = once<any>(viewer, "peer-left");
    const t0 = Date.now();
    drop(host);
    await sleep(GRACE / 2);
    expect(events).toEqual([]);
    expect((await left).id).toBe(hostId);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(GRACE - 50);
    expect(events).toEqual([`peer-stopped-sharing:${hostId}`, `peer-left:${hostId}`]);

    // a late rejoin is a brand-new peer
    const host2 = await connect();
    host2.emit("join-room", { slug: "grace-room", clientId: "host-client", resume: true });
    const hj = await once<any>(host2, "room-joined");
    expect(hj.selfId).not.toBe(hostId);
  });

  it("an explicit disconnect emits peer-left immediately, even for a resume-capable peer", async () => {
    const { host, viewer, hostId } = await setup();
    const left = once<any>(viewer, "peer-left");
    const t0 = Date.now();
    host.disconnect();
    expect((await left).id).toBe(hostId);
    expect(Date.now() - t0).toBeLessThan(GRACE / 2);
  });

  it("a peer that did not opt in (no resume) gets peer-left immediately on an abnormal drop", async () => {
    const { viewer, events } = await setup();
    const other = await connect();
    other.emit("join-room", { slug: "grace-room", clientId: "legacy" });
    const oj = await once<any>(other, "room-joined");
    await once(viewer, "peer-joined");
    const left = once<any>(viewer, "peer-left");
    drop(other);
    expect((await left).id).toBe(oj.selfId);
    expect(events).toContain(`peer-left:${oj.selfId}`);
  });

  it("the peer stays in the room's peer list during the grace", async () => {
    const { host, hostId, slug } = await setup();
    drop(host);
    await sleep(100);
    const late = await connect();
    late.emit("join-room", { slug, clientId: "late" });
    const lj = await once<any>(late, "room-joined");
    expect(lj.peers.map((p: any) => p.id)).toContain(hostId);
  });

  it("rejoining a different room does not cancel the grace of the old one", async () => {
    const { host, viewer, hostId } = await setup();
    drop(host);
    const host2 = await connect();
    host2.emit("join-room", { slug: "other-room", clientId: "host-client", resume: true });
    const hj = await once<any>(host2, "room-joined");
    expect(hj.selfId).not.toBe(hostId);
    expect((await once<any>(viewer, "peer-left")).id).toBe(hostId);
  });

  it("two quick drops in a row stay within a fresh grace each time", async () => {
    const { hostToken, host, viewer, hostId, viewerId, events, slug } = await setup();
    drop(host);
    await sleep(250);
    const h2 = await connect();
    h2.emit("join-room", { slug, clientId: "host-client", resume: true, resumeToken: hostToken });
    expect((await once<any>(h2, "room-joined")).selfId).toBe(hostId);
    drop(h2);
    await sleep(250); // > GRACE since the first drop, < GRACE since the second
    const h3 = await connect();
    h3.emit("join-room", { slug, clientId: "host-client", resume: true, resumeToken: hostToken });
    expect((await once<any>(h3, "room-joined")).selfId).toBe(hostId);
    const got = once<any>(viewer, "signal");
    h3.emit("signal", { to: viewerId, data: 3 });
    expect((await got).from).toBe(hostId);
    await sleep(GRACE + 200);
    expect(events).toEqual([]);
  });

  it("a rejoin while the old socket is still considered alive takes over and kicks the stale socket without peer-left", async () => {
    const { hostToken, host, viewer, hostId, viewerId, events, slug } = await setup();
    const h2 = await connect();
    h2.emit("join-room", { slug, clientId: "host-client", resume: true, resumeToken: hostToken });
    expect((await once<any>(h2, "room-joined")).selfId).toBe(hostId);
    await sleep(GRACE + 200);
    expect(events).toEqual([]);
    expect(host.connected).toBe(false);
    const got = once<any>(viewer, "signal");
    h2.emit("signal", { to: viewerId, data: 1 });
    await got;
  });

  it("an explicit disconnect of the resumed socket still emits peer-left immediately", async () => {
    const { hostToken, host, viewer, hostId, slug } = await setup();
    drop(host);
    const h2 = await connect();
    h2.emit("join-room", { slug, clientId: "host-client", resume: true, resumeToken: hostToken });
    await once(h2, "room-joined");
    const left = once<any>(viewer, "peer-left");
    h2.disconnect();
    expect((await left).id).toBe(hostId);
  });
});
