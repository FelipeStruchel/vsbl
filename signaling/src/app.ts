import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server as HttpServer } from "node:http";
import { Server as IOServer } from "socket.io";
import type { Pool } from "pg";
import { RoomRegistry } from "./rooms.js";
import { buildIceServers } from "./turn.js";

const SLUG_RE = /^[a-z0-9-]{6,64}$/;

export interface AppConfig {
  turnSecret: string;
  turnHost: string;
  turnTtlSeconds: number;
  pool: Pool;
  /** How long a resume-capable peer that dropped abnormally stays in its room
   * (no `peer-left`) waiting for a rejoin with the same clientId. 0 disables. */
  peerGraceMs?: number;
}

export const DEFAULT_PEER_GRACE_MS = 8000;

/** Disconnect reasons meaning "the link died", as opposed to the client (or the
 * server) deliberately closing the socket. Only these earn a grace period. */
const ABNORMAL_REASONS = new Set(["transport close", "ping timeout", "transport error"]);

interface Resumable {
  key: string; // `${slug}\0${clientId}\0${token}`
  slug: string;
  socketId: string; // the socket currently carrying this peer
  /** Secret issued in `room-joined`; a takeover must present it. Proves the
   * resuming socket is the one that already passed the room's password gate
   * (the clientId alone is a long-lived device token, not a room credential). */
  token: string;
  timer?: NodeJS.Timeout;
}

function regKey(slug: string, clientId: string, token: string): string {
  return `${slug}\0${clientId}\0${token}`;
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export function createApp(cfg: AppConfig): { httpServer: HttpServer; io: IOServer } {
  const httpServer = createServer();
  const io = new IOServer(httpServer, { cors: { origin: true } });
  const rooms = new RoomRegistry(cfg.pool);
  const graceMs = cfg.peerGraceMs ?? DEFAULT_PEER_GRACE_MS;
  // Peers that opted in with `resume: true` on join-room (+ a clientId). The
  // peer id seen by everyone else ("stable id") is the id of the FIRST socket
  // of the peer; a resumed socket keeps using it (see join-room below).
  const resumables = new Map<string, Resumable>(); // stable peerId -> registration
  const byKey = new Map<string, string>(); // key -> stable peerId

  const unregister = (peerId: string): void => {
    const reg = resumables.get(peerId);
    if (!reg) return;
    if (reg.timer) clearTimeout(reg.timer);
    resumables.delete(peerId);
    if (byKey.get(reg.key) === peerId) byKey.delete(reg.key);
  };

  /** Removes the peer from its room and announces it to the others. */
  const announceLeft = async (peerId: string): Promise<void> => {
    const left = await rooms.leave(peerId);
    if (left) {
      if (left.peer.sharing) io.to(left.slug).emit("peer-stopped-sharing", { id: peerId });
      io.to(left.slug).emit("peer-left", { id: peerId });
    }
  };

  io.on("connection", (socket) => {
    socket.data.peerId = socket.id;
    const pid = (): string => socket.data.peerId as string;

    socket.on(
      "join-room",
      async (
        payload: {
          slug?: unknown;
          password?: unknown;
          clientId?: unknown;
          username?: unknown;
          resume?: unknown;
          resumeToken?: unknown;
        } = {},
      ) => {
        try {
          const slug = payload?.slug;
          if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
            socket.emit("error-msg", { code: "bad-slug", message: "código de sala inválido" });
            return;
          }
          const password = typeof payload?.password === "string" ? payload.password : undefined;
          const clientId = typeof payload?.clientId === "string" ? payload.clientId : undefined;
          const username = typeof payload?.username === "string" ? payload.username : undefined;
          // A socket already in another room is moved: tear the old membership down
          // first so it is not left behind as a phantom peer.
          const resume = payload?.resume === true && clientId !== undefined;
          const resumeToken = typeof payload?.resumeToken === "string" ? payload.resumeToken : undefined;
          // Resume: the same clientId re-joining the same room takes over its
          // previous peer (in grace after a drop, or still looking alive on a
          // half-open socket) and keeps ITS id, so nobody else in the room ever
          // sees the peer leave and come back.
          // Looked up BY the token (a join presenting none/a wrong one never finds a registration, and a
          // token-less join cannot shadow the legitimate registration of the same clientId).
          const resumedId =
            resume && resumeToken !== undefined ? byKey.get(regKey(slug, clientId!, resumeToken)) : undefined;
          const candidate = resumedId !== undefined ? resumables.get(resumedId) : undefined;
          if (
            resumedId !== undefined &&
            candidate !== undefined &&
            tokensEqual(resumeToken!, candidate.token) &&
            resumedId !== pid() &&
            (await rooms.roomOf(resumedId)) === slug
          ) {
            const reg = candidate;
            if (reg.timer) clearTimeout(reg.timer);
            reg.timer = undefined;
            const stale = reg.socketId;
            reg.socketId = socket.id; // before the kick, so the stale socket's disconnect is ignored
            if (stale !== socket.id) io.sockets.sockets.get(stale)?.disconnect(true);
            socket.data.peerId = resumedId;
            void socket.join(resumedId); // signals addressed to the stable id reach this socket
          }
          const prev = await rooms.roomOf(pid());
          if (prev !== undefined && prev !== slug) {
            unregister(pid());
            const left = await rooms.leave(pid());
            void socket.leave(prev);
            if (left?.peer.sharing) socket.to(prev).emit("peer-stopped-sharing", { id: pid() });
            socket.to(prev).emit("peer-left", { id: pid() });
          }
          // A same-slug re-join (client reconnect) must still get a fresh
          // room-joined, but must not re-announce the peer to the room.
          const isNewMember = (await rooms.roomOf(pid())) !== slug;
          const result = await rooms.join(slug, pid(), password, clientId, username);
          if ("error" in result) {
            socket.emit("error-msg", {
              code: result.error,
              message: result.error === "password-required" ? "esta sala exige uma senha" : "senha incorreta",
            });
            return;
          }
          const self = result;
          void socket.join(slug);
          let issuedToken: string | undefined;
          if (resume) {
            // A resumed socket keeps the token it presented; a fresh join gets a new one.
            const kept = resumables.get(pid());
            issuedToken =
              kept && resumeToken !== undefined && tokensEqual(resumeToken, kept.token)
                ? kept.token
                : randomBytes(24).toString("base64url");
            unregister(pid());
            const key = regKey(slug, clientId!, issuedToken);
            resumables.set(pid(), { key, slug, socketId: socket.id, token: issuedToken });
            byKey.set(key, pid());
          } else if (resumables.get(pid())?.socketId === socket.id) {
            unregister(pid()); // re-joined without opting in: back to plain semantics
          }
          socket.emit("room-joined", {
            selfId: pid(),
            ...(issuedToken !== undefined ? { resumeToken: issuedToken } : {}),
            isOwner: self.isOwner,
            username: self.username,
            roomCreated: self.roomCreated,
            peers: (await rooms.peers(slug)).filter((p) => p.id !== pid()),
            iceServers: buildIceServers(cfg.turnHost, cfg.turnSecret, cfg.turnTtlSeconds, Date.now()),
          });
          if (isNewMember) {
            socket.to(slug).emit("peer-joined", {
              id: pid(),
              isOwner: self.isOwner,
              sharing: self.sharing,
              username: self.username,
            });
          }
        } catch (err) {
          console.error("[signaling] join-room failed", err);
          socket.emit("error-msg", { code: "server-error", message: "erro interno, tente novamente" });
        }
      },
    );

    // No permission check -- any peer connected to a room can start or stop
    // sharing at any moment (spec 3 §2/§3). A socket not currently in any
    // room is a silent no-op, same as RoomRegistry's own no-op behavior.
    socket.on("start-sharing", async () => {
      try {
        const slug = await rooms.roomOf(pid());
        if (!slug) return;
        await rooms.startSharing(pid());
        socket.to(slug).emit("peer-sharing", { id: pid() });
      } catch (err) {
        console.error("[signaling] start-sharing failed", err);
      }
    });

    socket.on("stop-sharing", async () => {
      try {
        const slug = await rooms.roomOf(pid());
        if (!slug) return;
        await rooms.stopSharing(pid());
        socket.to(slug).emit("peer-stopped-sharing", { id: pid() });
      } catch (err) {
        console.error("[signaling] stop-sharing failed", err);
      }
    });

    socket.on("signal", async (payload: { to?: unknown; data?: unknown } = {}) => {
      try {
        const to = payload?.to;
        if (typeof to !== "string" || !(await rooms.sameRoom(pid(), to))) return;
        io.to(to).emit("signal", { from: pid(), data: payload.data });
      } catch (err) {
        console.error("[signaling] signal relay failed", err);
      }
    });

    socket.on("disconnect", async (reason: string) => {
      try {
        const peerId = pid();
        const reg = resumables.get(peerId);
        if (reg && reg.socketId !== socket.id) return; // superseded by a resumed socket
        if (reg && graceMs > 0 && ABNORMAL_REASONS.has(reason)) {
          // Link died, not a deliberate leave: keep the peer in the room for a
          // while so a quick reconnect is invisible to everyone else.
          reg.timer = setTimeout(() => {
            unregister(peerId);
            announceLeft(peerId).catch((err) => console.error("[signaling] grace expiry failed", err));
          }, graceMs);
          reg.timer.unref();
          return;
        }
        unregister(peerId);
        await announceLeft(peerId);
      } catch (err) {
        console.error("[signaling] disconnect cleanup failed", err);
      }
    });
  });

  return { httpServer, io };
}
