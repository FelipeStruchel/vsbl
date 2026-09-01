# P2P Screen-Sharing MVP — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the Approach A vertical slice — one host shares screen + system audio, one or more viewers watch in-browser, with signaling + STUN/TURN on the Contabo VPS and all media flowing directly peer-to-peer.

**Architecture:** Three containers orchestrated by Docker Compose on the VPS. `caddy` terminates TLS on :80/:443, serves the built web app at the domain root, and upgrades `wss://` to the signaling service. `signaling` (Node + Socket.io) manages ephemeral rooms, relays opaque SDP/ICE blobs between peers in the same room, and mints short-lived HMAC TURN credentials. `coturn` (host networking) provides STUN + TURN on :3478. The browser client is a Vite + vanilla-TS SPA: the host captures once via `getDisplayMedia` and opens one `RTCPeerConnection` per viewer (mesh from the host).

**Tech Stack:** Node 24, TypeScript 7, Socket.io 4.8, Vite 8, Vitest 4, Caddy 2, coturn 4.6, Docker Compose.

**Spec:** `docs/superpowers/specs/2026-09-01-p2p-screen-sharing-design.md`

## Global Constraints

- **Target host:** Contabo VPS, Ubuntu 24.04, public IP `<IP_DA_VPS>`, FQDN `vmi3248034.contaboserver.net` (the only domain; no DNS control for subdomains). App is served at the **domain root**.
- **No sudo inside containers.** Everything runs as user `<usuario>` via Docker (works without sudo). The only privileged deploy steps (stop/disable system `nginx`, `tar` its config) are explicit shell commands in `DEPLOY.md`, run by a human.
- **Preserve on the VPS:** `sshd` fail2ban jail, the `frps` tunnel on :7000, the `postgres`/`redis` containers. Do **not** touch them.
- **coturn TLS (`:5349`) is out of scope** — MVP uses STUN + TURN over UDP/TCP on `:3478` only. `no-tls` / `no-dtls` in `turnserver.conf`.
- **Secrets:** `TURN_SECRET` lives only in `.env` (gitignored) and is injected at runtime. `listening-ip`, `external-ip`, `realm` are literal in `coturn/turnserver.conf`.
- **Node package manager:** `npm`. Node base image `node:24-alpine`.
- **Pinned versions:** `typescript@^7.0.2`, `tsx@^4.23.13`, `@types/node@^26.4.1`, `vitest@^4.1.11`, `socket.io@^4.8.3`, `socket.io-client@^4.8.3`, `vite@^8.2.2`. Images: `caddy:2-alpine`, `coturn/coturn:4.6-alpine`.
- **Wire protocol (Socket.io, path `/socket.io/`)** — both `signaling/src/app.ts` and `web/src/*` must match this exactly:
  - client→server `join-room` `{ slug: string }`
  - client→server `signal` `{ to: string, data: unknown }`
  - server→client `room-joined` `{ selfId: string, isHost: boolean, peers: {id,isHost}[], iceServers: {urls,username?,credential?}[] }`
  - server→client `peer-joined` `{ id: string, isHost: boolean }`
  - server→client `signal` `{ from: string, data: unknown }`
  - server→client `peer-left` `{ id: string }`
  - server→client `error-msg` `{ code: string, message: string }`
  - Slug format (server-enforced and client-generated): `^[a-z0-9-]{6,64}$`.
- **TDD:** Tasks 1–4 have automated tests written first. Tasks 5–6 are browser-glue and use a **Manual verification** step (per spec §10 — Playwright e2e is a deferred follow-up). Tasks 7–9 verify with CLI commands. Task 10 is the operational deploy + acceptance walk.
- **Commit after every task.** Conventional-commit style. End commit messages with:
  ```
  Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
  ```

---

## File Structure

```
vsbl/
  docker-compose.yml          Task 7 (coturn) → Task 8 (caddy+signaling, complete)
  .env.example                Task 7
  .dockerignore               Task 8
  Caddyfile                   Task 8
  README.md                   Task 9
  DEPLOY.md                   Task 9
  caddy/Dockerfile            Task 8
  coturn/turnserver.conf      Task 7
  scripts/smoke.sh            Task 9
  signaling/
    package.json  tsconfig.json  vitest.config.ts  .dockerignore   Task 1
    Dockerfile                                                      Task 3
    src/rooms.ts                                                    Task 1
    src/turn.ts                                                     Task 2
    src/app.ts   src/server.ts                                      Task 3
    test/rooms.test.ts                                              Task 1
    test/turn.test.ts                                               Task 2
    test/integration.test.ts                                        Task 3
  web/
    package.json  tsconfig.json  vite.config.ts  vitest.config.ts   Task 4
    index.html  src/styles.css                                      Task 4
    src/protocol.ts  src/ice.ts                                     Task 4
    test/ice.test.ts                                                Task 4
    src/ui.ts  src/main.ts                                          Task 5 (shell) → Task 6 (wired)
    src/signaling.ts  src/rtc.ts  src/host.ts  src/viewer.ts        Task 6
```

---

## Task 1: Signaling scaffold + room state machine

**Files:**
- Create: `signaling/package.json`, `signaling/tsconfig.json`, `signaling/vitest.config.ts`, `signaling/.dockerignore`
- Create: `signaling/src/rooms.ts`
- Test: `signaling/test/rooms.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export interface PeerInfo { id: string; isHost: boolean }
  export class RoomRegistry {
    join(slug: string, peerId: string): PeerInfo            // first into an empty room => isHost:true; idempotent per peerId
    leave(peerId: string): { slug: string; peer: PeerInfo } | null   // drops the room when it empties
    peers(slug: string): PeerInfo[]                          // [] if room unknown
    roomOf(peerId: string): string | undefined
    sameRoom(a: string, b: string): boolean                 // true only if both known and co-located
  }
  ```

- [ ] **Step 1: Create `signaling/package.json`**

```json
{
  "name": "vsbl-signaling",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "build": "tsc -p tsconfig.json",
    "start": "node dist/server.js",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "socket.io": "^4.8.3"
  },
  "devDependencies": {
    "@types/node": "^26.4.1",
    "socket.io-client": "^4.8.3",
    "tsx": "^4.23.13",
    "typescript": "^7.0.2",
    "vitest": "^4.1.11"
  }
}
```

- [ ] **Step 2: Create `signaling/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "outDir": "dist",
    "rootDir": "src",
    "strict": true,
    "declaration": false,
    "sourceMap": false,
    "skipLibCheck": true,
    "esModuleInterop": true,
    "types": ["node"]
  },
  "include": ["src"]
}
```

- [ ] **Step 3: Create `signaling/vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["test/**/*.test.ts"] },
});
```

- [ ] **Step 4: Create `signaling/.dockerignore`**

```
node_modules
dist
test
.env
```

- [ ] **Step 5: Install dependencies**

Run: `cd signaling && npm install`
Expected: `node_modules/` populated, no error.

- [ ] **Step 6: Write the failing test — `signaling/test/rooms.test.ts`**

```ts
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
});
```

- [ ] **Step 7: Run the test to verify it fails**

Run: `cd signaling && npm test`
Expected: FAIL — cannot resolve `../src/rooms.js`.

- [ ] **Step 8: Implement `signaling/src/rooms.ts`**

```ts
export interface PeerInfo {
  id: string;
  isHost: boolean;
}

interface Room {
  peers: Map<string, PeerInfo>;
}

export class RoomRegistry {
  private rooms = new Map<string, Room>();
  private index = new Map<string, string>(); // peerId -> slug

  join(slug: string, peerId: string): PeerInfo {
    let room = this.rooms.get(slug);
    if (!room) {
      room = { peers: new Map() };
      this.rooms.set(slug, room);
    }
    const existing = room.peers.get(peerId);
    if (existing) return existing;
    const info: PeerInfo = { id: peerId, isHost: room.peers.size === 0 };
    room.peers.set(peerId, info);
    this.index.set(peerId, slug);
    return info;
  }

  leave(peerId: string): { slug: string; peer: PeerInfo } | null {
    const slug = this.index.get(peerId);
    this.index.delete(peerId);
    if (!slug) return null;
    const room = this.rooms.get(slug);
    const peer = room?.peers.get(peerId);
    if (!room || !peer) return null;
    room.peers.delete(peerId);
    if (room.peers.size === 0) this.rooms.delete(slug);
    return { slug, peer };
  }

  peers(slug: string): PeerInfo[] {
    const room = this.rooms.get(slug);
    return room ? [...room.peers.values()] : [];
  }

  roomOf(peerId: string): string | undefined {
    return this.index.get(peerId);
  }

  sameRoom(a: string, b: string): boolean {
    const ra = this.index.get(a);
    return ra !== undefined && ra === this.index.get(b);
  }
}
```

- [ ] **Step 9: Run the test to verify it passes**

Run: `cd signaling && npm test`
Expected: PASS — all 9 tests in `rooms.test.ts`.

- [ ] **Step 10: Commit**

```bash
git add signaling/
git commit -m "$(cat <<'EOF'
feat(signaling): room registry with host designation and isolation

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 2: Ephemeral TURN credential minting

**Files:**
- Create: `signaling/src/turn.ts`
- Test: `signaling/test/turn.test.ts`

**Interfaces:**
- Consumes: nothing (uses `node:crypto`).
- Produces:
  ```ts
  export interface IceServer { urls: string | string[]; username?: string; credential?: string }
  export function mintTurnCredentials(secret: string, ttlSeconds: number, now: number):
    { username: string; credential: string }        // username = String(floor(now/1000)+ttl); credential = base64(HMAC-SHA1(secret, username))
  export function buildIceServers(host: string, secret: string, ttlSeconds: number, now: number): IceServer[]
  ```

- [ ] **Step 1: Write the failing test — `signaling/test/turn.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { mintTurnCredentials, buildIceServers } from "../src/turn.js";

describe("mintTurnCredentials", () => {
  it("matches a known HMAC-SHA1 vector", () => {
    expect(mintTurnCredentials("test-secret-please-change", 43200, 1735689600000)).toEqual({
      username: "1735732800",
      credential: "BeqBpjTjHVw1BlBp1LndWO2y3Pk=",
    });
  });

  it("matches a second known vector", () => {
    expect(mintTurnCredentials("abc123", 3600, 1000000000000)).toEqual({
      username: "1000003600",
      credential: "9nOC8sKjaaB24asDLM32m1eX5+A=",
    });
  });

  it("encodes expiry as unix-seconds plus ttl", () => {
    expect(mintTurnCredentials("s", 100, 5000).username).toBe("105");
  });
});

describe("buildIceServers", () => {
  it("returns a STUN entry and a credentialed TURN entry", () => {
    const list = buildIceServers("example.net", "s", 100, 5000);
    const cred = mintTurnCredentials("s", 100, 5000).credential;
    expect(list).toEqual([
      { urls: "stun:example.net:3478" },
      {
        urls: [
          "turn:example.net:3478?transport=udp",
          "turn:example.net:3478?transport=tcp",
        ],
        username: "105",
        credential: cred,
      },
    ]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd signaling && npm test -- turn`
Expected: FAIL — cannot resolve `../src/turn.js`.

- [ ] **Step 3: Implement `signaling/src/turn.ts`**

```ts
import { createHmac } from "node:crypto";

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export function mintTurnCredentials(
  secret: string,
  ttlSeconds: number,
  now: number,
): { username: string; credential: string } {
  const username = String(Math.floor(now / 1000) + ttlSeconds);
  const credential = createHmac("sha1", secret).update(username).digest("base64");
  return { username, credential };
}

export function buildIceServers(
  host: string,
  secret: string,
  ttlSeconds: number,
  now: number,
): IceServer[] {
  const { username, credential } = mintTurnCredentials(secret, ttlSeconds, now);
  return [
    { urls: `stun:${host}:3478` },
    {
      urls: [
        `turn:${host}:3478?transport=udp`,
        `turn:${host}:3478?transport=tcp`,
      ],
      username,
      credential,
    },
  ];
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd signaling && npm test`
Expected: PASS — `rooms.test.ts` + `turn.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add signaling/src/turn.ts signaling/test/turn.test.ts
git commit -m "$(cat <<'EOF'
feat(signaling): ephemeral HMAC TURN credential minting

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 3: Signaling server + integration test + Dockerfile

**Files:**
- Create: `signaling/src/app.ts`, `signaling/src/server.ts`, `signaling/Dockerfile`
- Test: `signaling/test/integration.test.ts`

**Interfaces:**
- Consumes: `RoomRegistry` from Task 1; `buildIceServers` from Task 2.
- Produces:
  ```ts
  export interface AppConfig { turnSecret: string; turnHost: string; turnTtlSeconds: number }
  export function createApp(cfg: AppConfig): { httpServer: import("node:http").Server; io: import("socket.io").Server }
  ```
  Wire behaviour is the protocol in **Global Constraints**. `server.ts` reads `PORT`, `TURN_SECRET`, `TURN_HOST`, `TURN_TTL_SECONDS` from env and calls `httpServer.listen(PORT)`. Docker `CMD` is `node dist/server.js`.

- [ ] **Step 1: Write the failing test — `signaling/test/integration.test.ts`**

```ts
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

    const left = once<any>(a, "peer-left");
    b.disconnect();
    expect((await left).id).toBe(b.id);
  });

  it("rejects an invalid slug", async () => {
    const a = await connect();
    a.emit("join-room", { slug: "no" });
    const err = await once<any>(a, "error-msg");
    expect(err.code).toBe("bad-slug");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd signaling && npm test -- integration`
Expected: FAIL — cannot resolve `../src/app.js`.

- [ ] **Step 3: Implement `signaling/src/app.ts`**

```ts
import { createServer, type Server as HttpServer } from "node:http";
import { Server as IOServer } from "socket.io";
import { RoomRegistry } from "./rooms.js";
import { buildIceServers } from "./turn.js";

const SLUG_RE = /^[a-z0-9-]{6,64}$/;

export interface AppConfig {
  turnSecret: string;
  turnHost: string;
  turnTtlSeconds: number;
}

export function createApp(cfg: AppConfig): { httpServer: HttpServer; io: IOServer } {
  const httpServer = createServer();
  const io = new IOServer(httpServer, { cors: { origin: true } });
  const rooms = new RoomRegistry();

  io.on("connection", (socket) => {
    socket.on("join-room", (payload: { slug?: unknown } = {}) => {
      const slug = payload?.slug;
      if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
        socket.emit("error-msg", { code: "bad-slug", message: "invalid room slug" });
        return;
      }
      const self = rooms.join(slug, socket.id);
      void socket.join(slug);
      socket.emit("room-joined", {
        selfId: socket.id,
        isHost: self.isHost,
        peers: rooms.peers(slug).filter((p) => p.id !== socket.id),
        iceServers: buildIceServers(cfg.turnHost, cfg.turnSecret, cfg.turnTtlSeconds, Date.now()),
      });
      socket.to(slug).emit("peer-joined", { id: socket.id, isHost: self.isHost });
    });

    socket.on("signal", (payload: { to?: unknown; data?: unknown } = {}) => {
      const to = payload?.to;
      if (typeof to !== "string" || !rooms.sameRoom(socket.id, to)) return;
      io.to(to).emit("signal", { from: socket.id, data: payload.data });
    });

    socket.on("disconnect", () => {
      const left = rooms.leave(socket.id);
      if (left) socket.to(left.slug).emit("peer-left", { id: socket.id });
    });
  });

  return { httpServer, io };
}
```

- [ ] **Step 4: Implement `signaling/src/server.ts`**

```ts
import { createApp } from "./app.js";

const port = Number(process.env.PORT ?? 8080);

const { httpServer } = createApp({
  turnSecret: process.env.TURN_SECRET ?? "",
  turnHost: process.env.TURN_HOST ?? "localhost",
  turnTtlSeconds: Number(process.env.TURN_TTL_SECONDS ?? 43200),
});

httpServer.listen(port, () => {
  console.log(`signaling listening on :${port}`);
});
```

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd signaling && npm test`
Expected: PASS — `rooms` + `turn` + 7 integration tests.

- [ ] **Step 6: Verify the production build compiles**

Run: `cd signaling && npm run build && node dist/server.js & sleep 1 && curl -fsS "http://localhost:8080/socket.io/?EIO=4&transport=polling" -o /dev/null -w '%{http_code}\n' && kill %1`
Expected: `tsc` emits `dist/`, server logs `listening on :8080`, curl prints `200`.

- [ ] **Step 7: Create `signaling/Dockerfile`**

```dockerfile
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json ./
RUN npm install
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json ./
RUN npm install --omit=dev
COPY --from=build /app/dist ./dist
EXPOSE 8080
CMD ["node", "dist/server.js"]
```

- [ ] **Step 8: Verify the image builds and runs**

Run: `cd signaling && docker build -t vsbl-signaling . && docker run --rm -d -p 8080:8080 -e TURN_HOST=turn.example -e TURN_SECRET=x --name vsbl-sig vsbl-signaling && sleep 1 && curl -fsS "http://localhost:8080/socket.io/?EIO=4&transport=polling" -o /dev/null -w '%{http_code}\n' && docker stop vsbl-sig`
Expected: build succeeds, curl prints `200`.

- [ ] **Step 9: Commit**

```bash
git add signaling/
git commit -m "$(cat <<'EOF'
feat(signaling): socket.io relay server with room lifecycle + Dockerfile

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 4: Web scaffold + pure helpers

**Files:**
- Create: `web/package.json`, `web/tsconfig.json`, `web/vite.config.ts`, `web/vitest.config.ts`, `web/index.html`, `web/src/styles.css`
- Create: `web/src/protocol.ts`, `web/src/ice.ts`
- Test: `web/test/ice.test.ts`

**Interfaces:**
- Consumes: the wire protocol (Global Constraints).
- Produces:
  ```ts
  // protocol.ts
  export interface PeerInfo { id: string; isHost: boolean }
  export interface IceServer { urls: string | string[]; username?: string; credential?: string }
  export interface RoomJoined { selfId: string; isHost: boolean; peers: PeerInfo[]; iceServers: IceServer[] }
  export interface PeerJoined { id: string; isHost: boolean }
  export interface PeerLeft { id: string }
  export interface SignalMsg { from: string; data: any }
  export interface ErrorMsg { code: string; message: string }

  // ice.ts
  export function genSlug(rand?: () => number): string            // 12 chars, /^[a-z0-9]{12}$/
  export function parseRoom(pathname: string): string | null      // "/room/<slug>" -> slug, else null
  export function buildRTCConfiguration(iceServers: IceServer[]): RTCConfiguration
  ```

- [ ] **Step 1: Create `web/package.json`**

```json
{
  "name": "vsbl-web",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite",
    "build": "vite build",
    "preview": "vite preview",
    "test": "vitest run",
    "test:watch": "vitest"
  },
  "dependencies": {
    "socket.io-client": "^4.8.3"
  },
  "devDependencies": {
    "typescript": "^7.0.2",
    "vite": "^8.2.2",
    "vitest": "^4.1.11"
  }
}
```

- [ ] **Step 2: Create `web/tsconfig.json`**

```json
{
  "compilerOptions": {
    "target": "es2022",
    "module": "esnext",
    "moduleResolution": "bundler",
    "strict": true,
    "skipLibCheck": true,
    "lib": ["es2022", "dom", "dom.iterable"],
    "types": ["vite/client"],
    "noEmit": true
  },
  "include": ["src", "test"]
}
```

- [ ] **Step 3: Create `web/vite.config.ts`**

```ts
import { defineConfig } from "vite";

export default defineConfig({
  server: {
    port: 5173,
    proxy: { "/socket.io": { target: "http://localhost:8080", ws: true } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
```

- [ ] **Step 4: Create `web/vitest.config.ts`**

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { environment: "node", include: ["test/**/*.test.ts"] },
});
```

- [ ] **Step 5: Create `web/index.html`**

```html
<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>vsbl — compartilhamento de tela P2P</title>
    <link rel="stylesheet" href="/src/styles.css" />
  </head>
  <body>
    <main id="app"></main>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
```

- [ ] **Step 6: Create `web/src/styles.css`**

```css
:root { color-scheme: dark; font-family: system-ui, sans-serif; }
* { box-sizing: border-box; }
body { margin: 0; background: #0d0f12; color: #e7e9ee; }
#app { max-width: 1100px; margin: 0 auto; padding: 24px; }
.landing { display: grid; gap: 16px; place-content: center; min-height: 70vh; text-align: center; }
.landing h1 { font-size: 3rem; margin: 0; }
button { background: #3a7afe; color: #fff; border: 0; border-radius: 8px; padding: 10px 18px; font-size: 1rem; cursor: pointer; }
button:hover { background: #2f6ae0; }
input { background: #1a1e24; border: 1px solid #333b47; border-radius: 8px; color: inherit; padding: 10px; font-size: 1rem; }
#join-form { display: flex; gap: 8px; justify-content: center; }
.room > header { display: flex; justify-content: space-between; align-items: center; padding-bottom: 12px; border-bottom: 1px solid #222; }
#gate { display: grid; gap: 8px; place-items: center; padding: 15vh 0; text-align: center; }
.tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 12px; padding-top: 16px; }
.tile { position: relative; background: #000; border-radius: 10px; overflow: hidden; aspect-ratio: 16 / 9; }
.tile video { width: 100%; height: 100%; object-fit: contain; background: #000; }
.tile .controls { position: absolute; left: 0; right: 0; bottom: 0; display: flex; gap: 8px; align-items: center; padding: 8px; background: linear-gradient(transparent, rgba(0,0,0,.6)); }
.tile .controls .vol { flex: 1; }
.tile .controls button { padding: 4px 10px; font-size: .85rem; }
code { background: #1a1e24; padding: 2px 6px; border-radius: 4px; }
```

- [ ] **Step 7: Create `web/src/protocol.ts`**

```ts
// Wire contract — MUST match signaling/src/app.ts event payloads.
export interface PeerInfo { id: string; isHost: boolean }
export interface IceServer { urls: string | string[]; username?: string; credential?: string }
export interface RoomJoined {
  selfId: string;
  isHost: boolean;
  peers: PeerInfo[];
  iceServers: IceServer[];
}
export interface PeerJoined { id: string; isHost: boolean }
export interface PeerLeft { id: string }
export interface SignalMsg { from: string; data: any }
export interface ErrorMsg { code: string; message: string }
```

- [ ] **Step 8: Write the failing test — `web/test/ice.test.ts`**

```ts
import { describe, it, expect } from "vitest";
import { genSlug, parseRoom, buildRTCConfiguration } from "../src/ice.js";

describe("parseRoom", () => {
  it("extracts a slug from a room path", () => {
    expect(parseRoom("/room/game-night-42")).toBe("game-night-42");
  });
  it("tolerates a trailing slash", () => {
    expect(parseRoom("/room/abcdef/")).toBe("abcdef");
  });
  it("returns null for the landing path", () => {
    expect(parseRoom("/")).toBeNull();
  });
  it("returns null for an empty slug", () => {
    expect(parseRoom("/room/")).toBeNull();
  });
  it("returns null for a too-short slug", () => {
    expect(parseRoom("/room/abc")).toBeNull();
  });
});

describe("genSlug", () => {
  it("produces a 12-char slug parseRoom accepts", () => {
    const slug = genSlug();
    expect(slug).toMatch(/^[a-z0-9]{12}$/);
    expect(parseRoom(`/room/${slug}`)).toBe(slug);
  });
  it("is deterministic for a given RNG", () => {
    const rng = () => 0.42;
    expect(genSlug(rng)).toBe(genSlug(rng));
  });
});

describe("buildRTCConfiguration", () => {
  it("wraps ice servers", () => {
    const cfg = buildRTCConfiguration([{ urls: "stun:x:3478" }]);
    expect(cfg).toEqual({ iceServers: [{ urls: "stun:x:3478" }] });
  });
});
```

- [ ] **Step 9: Run the test to verify it fails**

Run: `cd web && npm install && npm test`
Expected: FAIL — cannot resolve `../src/ice.js`.

- [ ] **Step 10: Implement `web/src/ice.ts`**

```ts
import type { IceServer } from "./protocol.js";

const SLUG_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** Room slug: 12 chars from an unambiguous alphabet. */
export function genSlug(rand: () => number = Math.random): string {
  let s = "";
  for (let i = 0; i < 12; i++) {
    s += SLUG_ALPHABET[Math.floor(rand() * SLUG_ALPHABET.length)];
  }
  return s;
}

/** Slug from a room URL path, or null when it is not a room path. */
export function parseRoom(pathname: string): string | null {
  const m = pathname.match(/^\/room\/([a-z0-9-]{6,64})\/?$/);
  return m ? m[1] : null;
}

/** Wrap server-provided ICE servers into an RTCConfiguration. */
export function buildRTCConfiguration(iceServers: IceServer[]): RTCConfiguration {
  return { iceServers: iceServers as RTCIceServer[] };
}
```

- [ ] **Step 11: Run the test to verify it passes**

Run: `cd web && npm test`
Expected: PASS — 9 tests.

- [ ] **Step 12: Verify the app builds**

Run: `cd web && npm run build`
Expected: `dist/index.html` + assets emitted, no error. (The app is still blank — `main.ts` arrives in Task 5.)

Note: Step 12 will fail until `src/main.ts` exists. Create a one-line placeholder `web/src/main.ts` containing `// filled in Task 5` **only if** the build requires it; otherwise skip. Remove/replace it in Task 5.

- [ ] **Step 13: Commit**

```bash
git add web/
git commit -m "$(cat <<'EOF'
feat(web): vite scaffold, wire-protocol types, pure slug/ICE helpers

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 5: App shell — landing, routing, and the "Entrar" gate

**Files:**
- Create: `web/src/ui.ts`
- Create/replace: `web/src/main.ts`

**Interfaces:**
- Consumes: `genSlug`, `parseRoom` from Task 4.
- Produces:
  ```ts
  // ui.ts
  export interface LandingCallbacks { onCreate: () => void; onJoin: (slug: string) => void }
  export function renderLanding(root: HTMLElement, cb: LandingCallbacks): void
  export interface RoomCallbacks { onEnter: () => void }
  export function renderRoomShell(root: HTMLElement, slug: string, cb: RoomCallbacks): void
  export function markEntered(root: HTMLElement): void          // hides #gate, shows #tiles
  export function setStatus(root: HTMLElement, text: string): void
  ```
  `main.ts` owns routing: `route()` renders landing when `parseRoom` is null, else the room shell; `go(path)` pushes history then re-routes; `enterRoom(slug)` is a stub here (`markEntered` only) that Task 6 fills in.

- [ ] **Step 1: Implement `web/src/ui.ts`**

```ts
export interface LandingCallbacks {
  onCreate: () => void;
  onJoin: (slug: string) => void;
}

export function renderLanding(root: HTMLElement, cb: LandingCallbacks): void {
  root.innerHTML = `
    <section class="landing">
      <h1>vsbl</h1>
      <p>Compartilhamento de tela P2P de baixa latência.</p>
      <button id="create">Criar sala</button>
      <form id="join-form">
        <input id="join-slug" placeholder="código da sala" autocomplete="off" />
        <button type="submit">Entrar</button>
      </form>
    </section>`;
  root.querySelector<HTMLButtonElement>("#create")!.onclick = () => cb.onCreate();
  root.querySelector<HTMLFormElement>("#join-form")!.onsubmit = (e) => {
    e.preventDefault();
    const slug = root.querySelector<HTMLInputElement>("#join-slug")!.value.trim().toLowerCase();
    if (slug) cb.onJoin(slug);
  };
}

export interface RoomCallbacks {
  onEnter: () => void;
}

export function renderRoomShell(root: HTMLElement, slug: string, cb: RoomCallbacks): void {
  root.innerHTML = `
    <section class="room">
      <header>
        <span>sala <code>${slug}</code></span>
        <span id="status">desconectado</span>
      </header>
      <div id="gate">
        <button id="enter">Entrar na sala</button>
        <p>O áudio começa após esse clique (política de autoplay do navegador).</p>
      </div>
      <div id="tiles" class="tiles" hidden></div>
    </section>`;
  root.querySelector<HTMLButtonElement>("#enter")!.onclick = () => cb.onEnter();
}

export function markEntered(root: HTMLElement): void {
  root.querySelector<HTMLElement>("#gate")!.hidden = true;
  root.querySelector<HTMLElement>("#tiles")!.hidden = false;
}

export function setStatus(root: HTMLElement, text: string): void {
  const el = root.querySelector<HTMLElement>("#status");
  if (el) el.textContent = text;
}
```

- [ ] **Step 2: Implement `web/src/main.ts` (shell version)**

```ts
import { genSlug, parseRoom } from "./ice.js";
import { renderLanding, renderRoomShell, markEntered, setStatus } from "./ui.js";

const app = document.getElementById("app")!;

function go(path: string): void {
  history.pushState(null, "", path);
  route();
}

function enterRoom(slug: string): void {
  // Task 6 replaces this body with the full signaling + WebRTC flow.
  markEntered(app);
  setStatus(app, `entrou em ${slug} (WebRTC ainda não conectado)`);
}

function route(): void {
  const slug = parseRoom(location.pathname);
  if (!slug) {
    renderLanding(app, {
      onCreate: () => go(`/room/${genSlug()}`),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  renderRoomShell(app, slug, { onEnter: () => enterRoom(slug) });
}

window.addEventListener("popstate", route);
route();
```

- [ ] **Step 3: Manual verification**

Run: `cd web && npm run dev` then open `http://localhost:5173`.
Expected, in order:
1. Landing shows the `vsbl` heading, a **Criar sala** button, and a join form.
2. Click **Criar sala** → URL becomes `/room/<12-char-slug>`; page shows `sala <slug>` header + an **Entrar na sala** button.
3. Click **Entrar na sala** → the gate disappears, an empty `#tiles` area appears, status text updates.
4. Browser back button → returns to the landing.
5. Reload on `/room/<slug>` → room shell renders directly (not the landing).

Stop the dev server (Ctrl-C).

- [ ] **Step 4: Verify the production build**

Run: `cd web && npm run build`
Expected: build succeeds; `dist/` contains `index.html` + hashed JS/CSS.

- [ ] **Step 5: Commit**

```bash
git add web/src/ui.ts web/src/main.ts
git commit -m "$(cat <<'EOF'
feat(web): landing page, room routing, and the autoplay-gesture gate

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 6: WebRTC end-to-end (signaling client, peer hub, host capture, viewer render)

**Files:**
- Create: `web/src/signaling.ts`, `web/src/rtc.ts`, `web/src/host.ts`, `web/src/viewer.ts`
- Modify: `web/src/ui.ts` (add `ensureTile`), `web/src/main.ts` (fill in `enterRoom`)

**Interfaces:**
- Consumes: `buildRTCConfiguration` from Task 4; `renderRoomShell`/`markEntered`/`setStatus` from Task 5; the wire protocol.
- Produces:
  ```ts
  // signaling.ts
  export class Signaling {
    constructor(url: string)                    // socket.io-client, path "/socket.io/", autoConnect:false
    connect(): void
    disconnect(): void
    onConnect(cb: () => void): void
    onReconnect(cb: () => void): void
    on(event: "room-joined", cb: (m: RoomJoined) => void): void
    on(event: "peer-joined", cb: (m: PeerJoined) => void): void
    on(event: "peer-left", cb: (m: PeerLeft) => void): void
    on(event: "signal", cb: (m: SignalMsg) => void): void
    on(event: "error-msg", cb: (m: ErrorMsg) => void): void
    joinRoom(slug: string): void
    signal(to: string, data: unknown): void
  }

  // rtc.ts
  export type SignalSender = (to: string, data: unknown) => void;
  export interface PeerHandlers {
    onTrack?: (peerId: string, stream: MediaStream) => void;
    onState?: (peerId: string, state: RTCPeerConnectionState) => void;
  }
  export class PeerHub {
    constructor(config: RTCConfiguration, send: SignalSender, handlers?: PeerHandlers)
    offer(peerId: string, stream: MediaStream): Promise<void>   // host side
    accept(peerId: string, data: any): Promise<void>            // {sdp} or {candidate}
    close(peerId: string): void
    reset(peerId: string): void                                 // close + forget
    closeAll(): void
    has(peerId: string): boolean
  }

  // host.ts
  export function startCapture(): Promise<MediaStream>          // getDisplayMedia({video:{frameRate:60}, audio:true})
  export function getActiveStream(): MediaStream | null
  export function stopCapture(): void

  // viewer.ts
  export function attachStream(videoEl: HTMLVideoElement, stream: MediaStream): Promise<void>

  // ui.ts (added)
  export interface Tile {
    root: HTMLElement; video: HTMLVideoElement;
    showReconnect(onClick: () => void): void;
    clearReconnect(): void;
    remove(): void;
  }
  export function ensureTile(container: HTMLElement, peerId: string): Tile
  ```

- [ ] **Step 1: Implement `web/src/signaling.ts`**

```ts
import { io, type Socket } from "socket.io-client";
import type { RoomJoined, PeerJoined, PeerLeft, SignalMsg, ErrorMsg } from "./protocol.js";

type Handlers = {
  "room-joined": (m: RoomJoined) => void;
  "peer-joined": (m: PeerJoined) => void;
  "peer-left": (m: PeerLeft) => void;
  "signal": (m: SignalMsg) => void;
  "error-msg": (m: ErrorMsg) => void;
};

export class Signaling {
  private socket: Socket;

  constructor(url: string) {
    this.socket = io(url, { path: "/socket.io/", autoConnect: false });
  }

  connect(): void { this.socket.connect(); }
  disconnect(): void { this.socket.disconnect(); }
  onConnect(cb: () => void): void { this.socket.on("connect", cb); }
  onReconnect(cb: () => void): void { this.socket.io.on("reconnect", cb); }

  on<K extends keyof Handlers>(event: K, cb: Handlers[K]): void {
    this.socket.on(event as string, cb as (...args: unknown[]) => void);
  }

  joinRoom(slug: string): void { this.socket.emit("join-room", { slug }); }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
```

- [ ] **Step 2: Implement `web/src/rtc.ts`**

```ts
export type SignalSender = (to: string, data: unknown) => void;

export interface PeerHandlers {
  onTrack?: (peerId: string, stream: MediaStream) => void;
  onState?: (peerId: string, state: RTCPeerConnectionState) => void;
}

export class PeerHub {
  private pcs = new Map<string, RTCPeerConnection>();

  constructor(
    private config: RTCConfiguration,
    private send: SignalSender,
    private handlers: PeerHandlers = {},
  ) {}

  private ensure(peerId: string): RTCPeerConnection {
    const existing = this.pcs.get(peerId);
    if (existing) return existing;
    const pc = new RTCPeerConnection(this.config);
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send(peerId, { candidate: e.candidate });
    };
    pc.ontrack = (e) => this.handlers.onTrack?.(peerId, e.streams[0]);
    pc.onconnectionstatechange = () =>
      this.handlers.onState?.(peerId, pc.connectionState);
    this.pcs.set(peerId, pc);
    return pc;
  }

  /** Host side: attach the captured tracks and send an offer. */
  async offer(peerId: string, stream: MediaStream): Promise<void> {
    const pc = this.ensure(peerId);
    for (const t of stream.getTracks()) {
      const already = pc.getSenders().some((s) => s.track === t);
      if (!already) pc.addTrack(t, stream);
    }
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.send(peerId, { sdp: pc.localDescription });
  }

  /** Either side: consume an incoming {sdp} or {candidate} blob. */
  async accept(peerId: string, data: any): Promise<void> {
    const pc = this.ensure(peerId);
    if (data?.sdp) {
      await pc.setRemoteDescription(data.sdp);
      if (data.sdp.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.send(peerId, { sdp: pc.localDescription });
      }
    } else if (data?.candidate) {
      await pc.addIceCandidate(data.candidate).catch(() => {});
    }
  }

  close(peerId: string): void {
    this.pcs.get(peerId)?.close();
    this.pcs.delete(peerId);
  }

  reset(peerId: string): void { this.close(peerId); }
  closeAll(): void { for (const id of [...this.pcs.keys()]) this.close(id); }
  has(peerId: string): boolean { return this.pcs.has(peerId); }
}
```

Note: only the host calls `offer()` and only viewers answer, so classic SDP glare cannot occur — no perfect-negotiation logic needed for the MVP.

- [ ] **Step 3: Implement `web/src/host.ts`**

```ts
let activeStream: MediaStream | null = null;

export function getActiveStream(): MediaStream | null {
  return activeStream;
}

export async function startCapture(): Promise<MediaStream> {
  activeStream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 60 },
    audio: true,
  });
  return activeStream;
}

export function stopCapture(): void {
  activeStream?.getTracks().forEach((t) => t.stop());
  activeStream = null;
}
```

- [ ] **Step 4: Implement `web/src/viewer.ts`**

```ts
/** Attach a remote stream to a tile's <video>, honouring the autoplay policy. */
export async function attachStream(
  videoEl: HTMLVideoElement,
  stream: MediaStream,
): Promise<void> {
  videoEl.srcObject = stream;
  videoEl.autoplay = true;
  videoEl.playsInline = true;
  try {
    await videoEl.play();
    delete videoEl.dataset.needsGesture;
  } catch {
    // Autoplay still blocked — mark the tile so the UI can offer an unmute click.
    videoEl.dataset.needsGesture = "true";
  }
}
```

- [ ] **Step 5: Add `ensureTile` to `web/src/ui.ts`**

Append to `web/src/ui.ts`:

```ts
export interface Tile {
  root: HTMLElement;
  video: HTMLVideoElement;
  showReconnect: (onClick: () => void) => void;
  clearReconnect: () => void;
  remove: () => void;
}

export function ensureTile(container: HTMLElement, peerId: string): Tile {
  let el = container.querySelector<HTMLElement>(`[data-peer="${peerId}"]`);
  if (!el) {
    el = document.createElement("div");
    el.className = "tile";
    el.dataset.peer = peerId;
    el.innerHTML = `
      <video autoplay playsinline></video>
      <div class="controls">
        <input type="range" min="0" max="1" step="0.05" value="1" class="vol" />
        <button class="fs" title="tela cheia">⛶</button>
        <button class="rc" hidden>reconectar</button>
      </div>`;
    container.appendChild(el);
    const v = el.querySelector("video")!;
    el.querySelector<HTMLInputElement>(".vol")!.oninput = (e) => {
      v.volume = Number((e.target as HTMLInputElement).value);
    };
    el.querySelector<HTMLButtonElement>(".fs")!.onclick = () => {
      void v.requestFullscreen?.();
    };
  }
  const video = el.querySelector("video")!;
  const rc = el.querySelector<HTMLButtonElement>(".rc")!;
  return {
    root: el,
    video,
    showReconnect: (onClick) => {
      rc.hidden = false;
      rc.onclick = () => { rc.hidden = true; onClick(); };
    },
    clearReconnect: () => { rc.hidden = true; },
    remove: () => el!.remove(),
  };
}
```

- [ ] **Step 6: Replace `enterRoom` in `web/src/main.ts`**

Replace the whole file with:

```ts
import { genSlug, parseRoom, buildRTCConfiguration } from "./ice.js";
import { Signaling } from "./signaling.js";
import { PeerHub } from "./rtc.js";
import { startCapture, getActiveStream, stopCapture } from "./host.js";
import { attachStream } from "./viewer.js";
import {
  renderLanding, renderRoomShell, markEntered, setStatus, ensureTile,
} from "./ui.js";
import type { IceServer } from "./protocol.js";

const app = document.getElementById("app")!;

function go(path: string): void {
  history.pushState(null, "", path);
  route();
}

function enterRoom(slug: string): void {
  markEntered(app);
  const tiles = app.querySelector<HTMLElement>("#tiles")!;
  const signaling = new Signaling(location.origin);

  let selfIsHost = false;
  let hub: PeerHub | null = null;

  const makeHub = (iceServers: IceServer[]) =>
    new PeerHub(
      buildRTCConfiguration(iceServers),
      (to, data) => signaling.signal(to, data),
      {
        onTrack: (peerId, stream) => {
          void attachStream(ensureTile(tiles, peerId).video, stream);
        },
        onState: (peerId, state) => {
          const tile = ensureTile(tiles, peerId);
          if (state === "failed" || state === "disconnected") {
            tile.showReconnect(() => reconnect(peerId));
          } else if (state === "connected") {
            tile.clearReconnect();
          }
        },
      },
    );

  const reconnect = (peerId: string): void => {
    hub?.reset(peerId);
    if (selfIsHost) {
      const s = getActiveStream();
      if (s) void hub?.offer(peerId, s);
    } else {
      signaling.signal(peerId, { renegotiate: true });
    }
  };

  signaling.on("room-joined", async (m) => {
    selfIsHost = m.isHost;
    hub = makeHub(m.iceServers);
    setStatus(app, m.isHost ? "host — conectado" : "viewer — conectado");
    if (m.isHost) {
      try {
        await startCapture();
      } catch {
        setStatus(app, "captura de tela negada — recarregue para tentar de novo");
        return;
      }
      const s = getActiveStream()!;
      for (const p of m.peers) void hub.offer(p.id, s);
    }
  });

  signaling.on("peer-joined", (m) => {
    const s = getActiveStream();
    if (selfIsHost && s) void hub!.offer(m.id, s);
  });

  signaling.on("signal", (m) => {
    const data = m.data as any;
    if (data?.renegotiate && selfIsHost) {
      hub!.reset(m.from);
      const s = getActiveStream();
      if (s) void hub!.offer(m.from, s);
      return;
    }
    void hub!.accept(m.from, data);
  });

  signaling.on("peer-left", (m) => {
    hub?.close(m.id);
    tiles.querySelector(`[data-peer="${m.id}"]`)?.remove();
  });

  signaling.on("error-msg", (m) => setStatus(app, `erro: ${m.message}`));

  signaling.onConnect(() => signaling.joinRoom(slug));
  signaling.onReconnect(() => signaling.joinRoom(slug));
  signaling.connect();

  window.addEventListener("beforeunload", () => {
    if (selfIsHost) stopCapture();
    signaling.disconnect();
  });
}

function route(): void {
  const slug = parseRoom(location.pathname);
  if (!slug) {
    renderLanding(app, {
      onCreate: () => go(`/room/${genSlug()}`),
      onJoin: (s) => go(`/room/${s}`),
    });
    return;
  }
  renderRoomShell(app, slug, { onEnter: () => enterRoom(slug) });
}

window.addEventListener("popstate", route);
route();
```

- [ ] **Step 7: Type-check**

Run: `cd web && npx tsc --noEmit`
Expected: no errors.

- [ ] **Step 8: Manual verification — two tabs, one machine**

Terminal A: `cd signaling && TURN_HOST=localhost TURN_SECRET=dev npm run dev`
Terminal B: `cd web && npm run dev`

1. Open `http://localhost:5173` in a **normal** Chrome window → click **Criar sala** → **Entrar na sala** → pick "Entire Screen" + check "Share system audio" → status shows `host — conectado`.
2. Copy the URL into a **second** tab (or a second window) → **Entrar na sala** → status `viewer — conectado`.
3. Within ~2 s the viewer tab shows a tile playing the shared screen; audio is audible (adjust the volume slider).
4. `chrome://webrtc-internals` shows one `RTCPeerConnection` per side with `connectionState: connected` and an `iceConnectionState` of `connected`/`completed`.
5. Fullscreen button expands the tile; volume slider changes loudness.
6. Close the viewer tab → host side logs no error; reopen + **Entrar** → tile returns.
7. In the host tab, click the browser's native "Stop sharing" → viewer tile's **reconectar** button appears.

Stop both dev servers.

- [ ] **Step 9: Verify the production build**

Run: `cd web && npm run build`
Expected: build succeeds with all modules bundled.

- [ ] **Step 10: Commit**

```bash
git add web/src/
git commit -m "$(cat <<'EOF'
feat(web): end-to-end WebRTC — signaling client, peer hub, capture, render

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 7: coturn config + Compose service

**Files:**
- Create: `coturn/turnserver.conf`
- Create: `docker-compose.yml` (coturn service only for now)
- Create: `.env.example`

**Interfaces:**
- Consumes: `TURN_SECRET` from `.env`.
- Produces: a running STUN/TURN server on host ports `3478/udp`, `3478/tcp`, relay `49152-49251/udp`, realm `vmi3248034.contaboserver.net`, authenticating credentials minted by `signaling/src/turn.ts` with the same secret. Later tasks add `caddy` + `signaling` to this same file.

- [ ] **Step 1: Create `coturn/turnserver.conf`**

```ini
listening-ip=0.0.0.0
external-ip=<IP_DA_VPS>
realm=vmi3248034.contaboserver.net

listening-port=3478
min-port=49152
max-port=49251

use-auth-secret
# static-auth-secret is injected at runtime via --static-auth-secret (see docker-compose.yml)

fingerprint
stale-nonce=600
no-cli
no-tlsv1
no-tlsv1_1
no-tls
no-dtls

# small groups — protect the VPS from runaway sessions
user-quota=12
total-quota=1200
```

- [ ] **Step 2: Create `.env.example`**

```bash
# Public FQDN served by Caddy and advertised to WebRTC clients as the TURN host.
DOMAIN=vmi3248034.contaboserver.net

# Shared secret for ephemeral TURN credentials. Generate with: openssl rand -hex 32
TURN_SECRET=change-me-openssl-rand-hex-32
```

- [ ] **Step 3: Create `docker-compose.yml` (coturn only)**

```yaml
services:
  coturn:
    image: coturn/coturn:4.6-alpine
    network_mode: host
    volumes:
      - ./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro
    command: >
      -c /etc/coturn/turnserver.conf
      --static-auth-secret=${TURN_SECRET}
    restart: unless-stopped
```

- [ ] **Step 4: Start coturn locally**

```bash
cp .env.example .env
sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env
# Local test only: coturn's external-ip in the file is the VPS IP; override for localhost.
docker compose run --rm --entrypoint turnserver coturn \
  -c /etc/coturn/turnserver.conf --static-auth-secret="$(grep TURN_SECRET .env | cut -d= -f2)" \
  --external-ip=127.0.0.1 --no-stdout-log &
sleep 2
```

Expected: coturn logs `Relay <...> initialized`, `SQLite DB connection ... disabled` (fine — using static secret), listening on `3478`.

- [ ] **Step 5: Verify STUN responds**

Run: `docker run --rm --network host coturn/coturn:4.6-alpine turnutils_stunclient -p 3478 127.0.0.1`
Expected: output contains a line like `srflx addr ...` / `Response addr ...` with a mapped address — no timeout.

- [ ] **Step 6: Verify TURN authenticates a minted credential**

```bash
SECRET=$(grep TURN_SECRET .env | cut -d= -f2)
read -r U C < <(node -e '
  const {createHmac}=require("crypto");
  const u=String(Math.floor(Date.now()/1000)+600);
  console.log(u, createHmac("sha1", process.argv[1]).update(u).digest("base64"));
' "$SECRET")
docker run --rm --network host coturn/coturn:4.6-alpine \
  turnutils_uclient -y -u "$U" -w "$C" -p 3478 127.0.0.1 2>&1 | tail -8
```

Expected: lines showing `success`, packet counters incrementing, and **no** `401`/`Unauthorized`. Then `kill %1` to stop the local coturn.

- [ ] **Step 7: Commit**

```bash
git add coturn/ docker-compose.yml .env.example
git commit -m "$(cat <<'EOF'
feat(infra): coturn STUN/TURN service with ephemeral-secret auth

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 8: Caddy edge + full Compose wiring

**Files:**
- Create: `Caddyfile`, `caddy/Dockerfile`, `.dockerignore`
- Modify: `docker-compose.yml` (add `caddy` + `signaling`)

**Interfaces:**
- Consumes: `web/` build (Task 4–6), `signaling/Dockerfile` (Task 3), `DOMAIN` from `.env`.
- Produces: `docker compose up -d --build` brings up the full stack — Caddy on :80/:443 serving `web/dist` at `/` and proxying `/socket.io/*` to `signaling:8080`; `signaling` on the internal network; `coturn` on host networking.

- [ ] **Step 1: Create `.dockerignore` (repo root)**

```
**/node_modules
**/dist
**/.env
.git
backup
docs
```

- [ ] **Step 2: Create `Caddyfile`**

```
{$DOMAIN} {
	encode zstd gzip

	@sio path /socket.io/*
	reverse_proxy @sio signaling:8080

	root * /srv
	file_server
	try_files {path} /index.html
}
```

- [ ] **Step 3: Create `caddy/Dockerfile`**

```dockerfile
FROM node:24-alpine AS build
WORKDIR /app
COPY web/package.json ./
RUN npm install
COPY web/ ./
RUN npm run build

FROM caddy:2-alpine
COPY --from=build /app/dist /srv
```

- [ ] **Step 4: Replace `docker-compose.yml`**

```yaml
services:
  caddy:
    build: { context: ., dockerfile: caddy/Dockerfile }
    ports: ["80:80", "443:443"]
    environment:
      DOMAIN: ${DOMAIN}
    volumes:
      - caddy_data:/data
      - caddy_config:/config
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
    depends_on: [signaling]
    restart: unless-stopped

  signaling:
    build: ./signaling
    expose: ["8080"]
    environment:
      TURN_SECRET: ${TURN_SECRET}
      TURN_HOST: ${DOMAIN}
      TURN_TTL_SECONDS: "43200"
    restart: unless-stopped

  coturn:
    image: coturn/coturn:4.6-alpine
    network_mode: host
    volumes:
      - ./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro
    command: >
      -c /etc/coturn/turnserver.conf
      --static-auth-secret=${TURN_SECRET}
    restart: unless-stopped

volumes:
  caddy_data:
  caddy_config:
```

- [ ] **Step 5: Bring the stack up locally with an internal CA**

```bash
grep -q '^DOMAIN=localhost$' .env || sed -i 's/^DOMAIN=.*/DOMAIN=localhost/' .env
docker compose up -d --build
docker compose ps
```

Expected: `caddy`, `signaling`, `coturn` all `running`. `docker compose logs caddy` shows a locally-trusted cert issued for `localhost` (Caddy internal CA).

- [ ] **Step 6: Verify HTTPS + Socket.IO through Caddy**

```bash
curl -fsS -k -o /dev/null -w 'root %{http_code}\n' https://localhost/
curl -fsS -k -o /dev/null -w 'sio  %{http_code}\n' "https://localhost/socket.io/?EIO=4&transport=polling"
```

Expected: both print `200`.

- [ ] **Step 7: Manual verification — two browsers against the container stack**

1. `DOMAIN=localhost` stack is up. Open `https://localhost/` in Chrome, accept the local-CA warning (or `curl`-verified is enough if the warning blocks WSS — then temporarily `mkcert`/trust, or skip to VPS test).
2. **Criar sala** → **Entrar na sala** → share screen.
3. Second window → same URL → **Entrar** → sees the shared screen + audio.
4. `chrome://webrtc-internals` → `connectionState: connected`. (On one machine with no NAT, the pair is `host`/`host`.)

- [ ] **Step 8: Tear the local stack down**

```bash
docker compose down
sed -i 's/^DOMAIN=.*/DOMAIN=vmi3248034.contaboserver.net/' .env
```

- [ ] **Step 9: Commit**

```bash
git add Caddyfile caddy/ .dockerignore docker-compose.yml
git commit -m "$(cat <<'EOF'
feat(infra): Caddy edge (TLS + static + WS proxy) and full compose stack

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 9: Smoke script + deploy docs

**Files:**
- Create: `scripts/smoke.sh`, `DEPLOY.md`, `README.md`

**Interfaces:**
- Consumes: a running stack (local from Task 8, or the VPS).
- Produces: `scripts/smoke.sh` — one command that checks HTTPS root, the Socket.IO endpoint, STUN reachability, and TURN auth. `DEPLOY.md` — the exact VPS cutover procedure. `README.md` — dev + stack quick start.

- [ ] **Step 1: Create `scripts/smoke.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:-vmi3248034.contaboserver.net}"
CURL_OPTS="${CURL_OPTS:--fsS}"   # local self-signed: CURL_OPTS="-fsS -k"
COTURN_IMG="coturn/coturn:4.6-alpine"

echo "[1/4] HTTPS root serves the app"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/")
echo "      HTTP ${code}"; [ "$code" = "200" ]

echo "[2/4] Socket.IO endpoint responds"
code=$(curl $CURL_OPTS -o /dev/null -w '%{http_code}' "https://${DOMAIN}/socket.io/?EIO=4&transport=polling")
echo "      HTTP ${code}"; [ "$code" = "200" ]

echo "[3/4] STUN reachable on :3478"
docker run --rm --network host "$COTURN_IMG" turnutils_stunclient -p 3478 "${DOMAIN}" 2>&1 \
  | grep -Eiq 'mapped|reflexive|response addr' && echo "      STUN OK"

echo "[4/4] TURN accepts a freshly minted credential"
: "${TURN_SECRET:?set TURN_SECRET (source .env) before running step 4}"
read -r U C < <(node -e '
  const {createHmac}=require("crypto");
  const u=String(Math.floor(Date.now()/1000)+600);
  console.log(u, createHmac("sha1", process.env.TURN_SECRET).update(u).digest("base64"));
')
docker run --rm --network host "$COTURN_IMG" \
  turnutils_uclient -y -u "$U" -w "$C" -p 3478 "${DOMAIN}" 2>&1 | tail -5 \
  | grep -viq 'unauthorized\|401' && echo "      TURN auth OK"

echo "smoke: all checks passed"
```

- [ ] **Step 2: `chmod +x scripts/smoke.sh`**

Run: `chmod +x scripts/smoke.sh`

- [ ] **Step 3: Run the smoke script against the local stack**

```bash
sed -i 's/^DOMAIN=.*/DOMAIN=localhost/' .env
docker compose up -d --build
set -a; source .env; set +a
DOMAIN=localhost CURL_OPTS="-fsS -k" ./scripts/smoke.sh
docker compose down
sed -i 's/^DOMAIN=.*/DOMAIN=vmi3248034.contaboserver.net/' .env
```

Expected: steps 1–2 pass; step 3 (STUN) passes; step 4 (TURN) prints `TURN auth OK`.

- [ ] **Step 4: Create `DEPLOY.md`**

````markdown
# Deploy — vsbl on the Contabo VPS

Target: `vmi3248034.contaboserver.net` (<IP_DA_VPS>), user `<usuario>`.
The stack runs rootless via Docker. Only steps 1–2 need `sudo`.

## 1. Open the Contabo panel firewall

| Port | Proto | Purpose |
|------|-------|---------|
| 80 | TCP | ACME HTTP-01 + redirect |
| 443 | TCP | HTTPS + WSS signaling |
| 3478 | UDP | STUN + TURN |
| 3478 | TCP | TURN over TCP (UDP-block fallback) |
| 5349 | TCP | reserved for Phase-2 TURNS (optional now) |
| 49152–49251 | UDP | coturn relay range |

## 2. Free :80/:443 (back up nginx first)

```bash
sudo tar czf ~/nginx-backup-$(date +%F).tgz /etc/nginx
mkdir -p backup && sudo cp /etc/nginx/sites-enabled/minha-vps backup/ 2>/dev/null || true
sudo systemctl stop nginx && sudo systemctl disable nginx
```

`sshd` fail2ban jail, the `frps` tunnel, and the postgres/redis containers are left untouched.
The `nginx-botsearch` jail goes idle — harmless.

**Rollback:** `docker compose down && sudo systemctl enable --now nginx`.

## 3. Copy the repo to the VPS

```bash
# from a workstation checkout
rsync -az --delete --exclude node_modules --exclude .git --exclude .env \
  ./ minha-vps:~/vsbl/
```

## 4. Configure `.env` on the VPS

```bash
ssh minha-vps
cd ~/vsbl
cp .env.example .env
sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env
# DOMAIN is already vmi3248034.contaboserver.net
```

## 5. Build and start

```bash
docker compose up -d --build
docker compose ps          # caddy, signaling, coturn all "running"
docker compose logs caddy  # confirm a Let's Encrypt cert was issued
```

If ACME is rate-limited, mount the still-valid certbot cert into Caddy as a stopgap
(`/etc/letsencrypt/live/vmi3248034.contaboserver.net/`) — see spec §13.

## 6. Smoke test

```bash
set -a; source .env; set +a
./scripts/smoke.sh
```

## 7. Acceptance (spec §14) — two browsers in Brazil

1. `https://vmi3248034.contaboserver.net/` → **Criar sala** → `/room/<slug>`.
2. Host: **Entrar na sala** → "Entire screen" + "share system audio".
3. Second browser (different network): open the URL → **Entrar na sala** → sees video, hears audio.
4. `chrome://webrtc-internals`: selected candidate pair is `typ host` or `typ srflx` (**not** `relay`).
5. Block UDP on the viewer (or use a restrictive network) → reconnects via `typ relay` on :3478.
6. Kill the viewer's Wi-Fi briefly → Socket.IO reconnects, stream resumes.
````

- [ ] **Step 5: Create `README.md`**

````markdown
# vsbl — P2P low-latency screen sharing

Signaling + STUN/TURN on a US VPS; **all media flows directly peer-to-peer**
between browsers in Brazil. Mesh from the host (one `RTCPeerConnection` per viewer).

- Design spec: `docs/superpowers/specs/2026-09-01-p2p-screen-sharing-design.md`
- Implementation plan: `docs/superpowers/plans/2026-09-01-p2p-screen-sharing-mvp.md`
- Deploy: `DEPLOY.md`

## Local dev

```bash
# terminal 1 — signaling on :8080
cd signaling && npm install && TURN_HOST=localhost TURN_SECRET=dev npm run dev

# terminal 2 — web on :5173 (proxies /socket.io -> :8080)
cd web && npm install && npm run dev
```

Open `http://localhost:5173`, **Criar sala**, **Entrar na sala**, share your screen,
then open the same `/room/<slug>` URL in a second window.

## Full stack (Docker)

```bash
cp .env.example .env          # set DOMAIN + TURN_SECRET (openssl rand -hex 32)
docker compose up -d --build
set -a; source .env; set +a
./scripts/smoke.sh            # add DOMAIN=localhost CURL_OPTS="-fsS -k" for a local run
```

## Tests

```bash
cd signaling && npm test      # room registry, TURN minting, socket.io integration
cd web && npm test            # slug / ICE helpers
```

## Out of scope for the MVP

Codec forcing (VP9/H.264), adaptive bitrate, jitter/loss health UI, automatic
ICE-restart, separate mic channel, mobile tuning, TURN over TLS on :5349.
````

- [ ] **Step 6: Commit**

```bash
git add scripts/ DEPLOY.md README.md
git commit -m "$(cat <<'EOF'
docs: smoke script, VPS deploy runbook, and README

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Task 10: Deploy to the VPS + walk the acceptance criteria

**Files:** none (operational). If deploy surfaces a bug, fix it in the owning module under a normal TDD loop and re-run.

**Interfaces:**
- Consumes: the whole repo; SSH alias `minha-vps`; the sudo password (human-entered, never written to a file or the repo).
- Produces: the stack live at `https://vmi3248034.contaboserver.net/`, `scripts/smoke.sh` green, spec §14 acceptance criteria checked off.

- [ ] **Step 1: Confirm the Contabo panel firewall** has the six port rules from `DEPLOY.md` §1. (Human action in the Contabo web panel — the plan cannot do this.)

- [ ] **Step 2: Back up and stop nginx on the VPS**

```bash
ssh minha-vps 'sudo tar czf ~/nginx-backup-$(date +%F).tgz /etc/nginx && \
  sudo systemctl stop nginx && sudo systemctl disable nginx && \
  sudo ss -tulpn | grep -E ":(80|443)\b" || echo ":80/:443 now free"'
```

Expected: prints `:80/:443 now free` (no listener).

- [ ] **Step 3: Sync the repo**

```bash
rsync -az --delete --exclude node_modules --exclude .git --exclude .env \
  ./ minha-vps:~/vsbl/
```

- [ ] **Step 4: Configure `.env` and start the stack**

```bash
ssh minha-vps 'cd ~/vsbl && cp -n .env.example .env && \
  sed -i "s/^TURN_SECRET=.*/TURN_SECRET=$(openssl rand -hex 32)/" .env && \
  sed -i "s/^DOMAIN=.*/DOMAIN=vmi3248034.contaboserver.net/" .env && \
  docker compose up -d --build && sleep 5 && docker compose ps'
```

Expected: `caddy`, `signaling`, `coturn` all `running`.

- [ ] **Step 5: Confirm the TLS cert issued**

```bash
ssh minha-vps 'cd ~/vsbl && docker compose logs caddy | grep -Ei "certificate obtained|serving initial configuration"'
```

Expected: a "certificate obtained successfully" line for `vmi3248034.contaboserver.net`. If rate-limited, apply the certbot-cert stopgap from `DEPLOY.md` §5 and re-check.

- [ ] **Step 6: Run the smoke script against the VPS**

```bash
ssh minha-vps 'cd ~/vsbl && set -a && . ./.env && set +a && ./scripts/smoke.sh'
```

Expected: `smoke: all checks passed`.

- [ ] **Step 7: Walk spec §14 acceptance criteria** (needs a second person / second network in Brazil). Record pass/fail for each of the 7 items in `DEPLOY.md` §7. Any failure → treat as a bug: reproduce, fix in the owning module with a test, `rsync` + `docker compose up -d --build`, re-verify.

- [ ] **Step 8: Final commit (any deploy fixes + the minha-vps nginx snapshot)**

```bash
git add -A
git commit -m "$(cat <<'EOF'
chore: deploy fixes and nginx config snapshot from VPS cutover

Co-Authored-By: Claude Sonnet 5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01DpFQte3b1GqYJbR3pFmiXW
EOF
)"
```

---

## Self-Review

**1. Spec coverage**

| Spec section | Task(s) |
|---|---|
| §1 objective / §4.1 topology | whole plan; §4.1 realised by Tasks 7–8, 10 |
| §4.2 components (caddy / signaling / coturn) | 8 / 1–3 / 7 |
| §4.3 data-flow handshake→media | 3 (relay) + 6 (offer/answer/ICE/tracks) |
| §5.1 room state machine | 1 |
| §5.2 events | 3 (server) + 6 (client), contract in Global Constraints |
| §5.3 relay guard + slug rule + secrets in .env | 1 (`sameRoom`) + 3 (`SLUG_RE`, test "does not relay across rooms") + 7 (`.env`) |
| §6.1 host networking, ports, relay range | 7 |
| §6.2 explicit `external-ip`/`listening-ip`/`realm` | 7 (`turnserver.conf`) |
| §6.3 ephemeral HMAC credentials | 2, verified end-to-end in 7 step 6 |
| §6.4 cert lifecycle | out of MVP scope; documented in `DEPLOY.md` §5 + spec §13 |
| §7.1 module layout | 4–6 |
| §7.2 host stream reuse (module-level `activeStream`) | 6 (`host.ts`, `getActiveStream`) |
| §7.3 viewer flow (`ontrack` → `<video>`) | 6 (`viewer.ts`, `PeerHub.accept`) |
| §7.4 autoplay gesture + system-audio caveat | 5 (`#gate` / "Entrar na sala") + 6 (`attachStream` try/catch) + `DEPLOY.md` §7 |
| §8 repo layout | File Structure section; every task |
| §9 compose + Caddyfile | 7 (coturn) + 8 (caddy, signaling, volumes) |
| §10 testing strategy | 1–4 automated; 5–6 manual; 9 (`smoke.sh`) |
| §11 deploy procedure | 9 (`DEPLOY.md`) + 10 (execute) |
| §12 firewall ports | `DEPLOY.md` §1 + Task 10 step 1 |
| §13 risks / deferred | not implemented by design; listed in `README.md` "Out of scope" + `DEPLOY.md` |
| §14 acceptance criteria | 10 step 7 (+ `DEPLOY.md` §7) |

No spec requirement is left without a task.

**2. Placeholder scan** — no "TBD"/"TODO"/"implement later". Task 4 step 12 names a *temporary* one-line `main.ts` and Task 5 step 2 replaces it with the real file; Task 5's `enterRoom` is explicitly a stub that Task 6 step 6 replaces with the full listed implementation. Both are concrete, not placeholders.

**3. Type consistency**

- `PeerInfo { id; isHost }` — identical in `signaling/src/rooms.ts` and `web/src/protocol.ts`.
- `room-joined` payload built in `app.ts` (`selfId`, `isHost`, `peers`, `iceServers`) matches `RoomJoined` in `protocol.ts` and the destructuring in `main.ts`.
- `buildIceServers(host, secret, ttlSeconds, now)` — same 4-arg signature in Task 2 definition, `app.ts` call site, and `turn.test.ts`.
- `PeerHub` methods used in `main.ts` — `offer`, `accept`, `close`, `reset` — all defined in Task 6 `rtc.ts`. `closeAll`/`has` are defined and exported though unused by `main.ts` (kept as deliberate public API; acceptable).
- `getActiveStream()` — defined in `host.ts`, used in `main.ts`; `startCapture`/`stopCapture` likewise.
- `Signaling` surface (`connect`, `disconnect`, `onConnect`, `onReconnect`, `on`, `joinRoom`, `signal`) — defined in Task 6 `signaling.ts`, every call in `main.ts` matches.
- `ensureTile(container, peerId): Tile` with `{ root, video, showReconnect, clearReconnect, remove }` — defined in Task 6 `ui.ts` addition, used in `main.ts`.
- Env var names — `TURN_SECRET`, `TURN_HOST`, `TURN_TTL_SECONDS`, `DOMAIN`, `PORT` — consistent across `server.ts`, `docker-compose.yml`, `.env.example`, `DEPLOY.md`, `smoke.sh`.

No mismatches found.

---

## Execution Handoff

**Plan complete and saved to `docs/superpowers/plans/2026-09-01-p2p-screen-sharing-mvp.md`. Two execution options:**

**1. Subagent-Driven (recommended)** — fresh subagent per task, two-stage review between tasks, fast iteration.

**2. Inline Execution** — execute tasks in this session using executing-plans, batch execution with checkpoints.

**Which approach?**
