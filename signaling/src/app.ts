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
}

export function createApp(cfg: AppConfig): { httpServer: HttpServer; io: IOServer } {
  const httpServer = createServer();
  const io = new IOServer(httpServer, { cors: { origin: true } });
  const rooms = new RoomRegistry(cfg.pool);

  io.on("connection", (socket) => {
    socket.on(
      "join-room",
      async (payload: { slug?: unknown; password?: unknown; clientId?: unknown; asPresenter?: unknown } = {}) => {
        try {
          const slug = payload?.slug;
          if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
            socket.emit("error-msg", { code: "bad-slug", message: "código de sala inválido" });
            return;
          }
          const password = typeof payload?.password === "string" ? payload.password : undefined;
          const clientId = typeof payload?.clientId === "string" ? payload.clientId : undefined;
          const asPresenter = payload?.asPresenter === true;
          // A socket already in another room is moved: tear the old membership down
          // first so it is not left behind as a phantom peer (which would keep the
          // room alive and poison host election).
          const prev = await rooms.roomOf(socket.id);
          if (prev !== undefined && prev !== slug) {
            await rooms.leave(socket.id);
            void socket.leave(prev);
            socket.to(prev).emit("peer-left", { id: socket.id });
          }
          // A same-slug re-join (client reconnect) must still get a fresh
          // room-joined, but must not re-announce the peer to the room.
          const isNewMember = (await rooms.roomOf(socket.id)) !== slug;
          const result = await rooms.join(slug, socket.id, password, clientId, asPresenter);
          if ("error" in result) {
            socket.emit("error-msg", {
              code: result.error,
              message: result.error === "password-required" ? "esta sala exige uma senha" : "senha incorreta",
            });
            return;
          }
          const self = result;
          void socket.join(slug);
          socket.emit("room-joined", {
            selfId: socket.id,
            isHost: self.isHost,
            roomCreated: self.roomCreated,
            peers: (await rooms.peers(slug)).filter((p) => p.id !== socket.id),
            iceServers: buildIceServers(cfg.turnHost, cfg.turnSecret, cfg.turnTtlSeconds, Date.now()),
          });
          if (isNewMember) socket.to(slug).emit("peer-joined", { id: socket.id, isHost: self.isHost });
        } catch (err) {
          console.error("[signaling] join-room failed", err);
          socket.emit("error-msg", { code: "server-error", message: "erro interno, tente novamente" });
        }
      },
    );

    socket.on("signal", async (payload: { to?: unknown; data?: unknown } = {}) => {
      try {
        const to = payload?.to;
        if (typeof to !== "string" || !(await rooms.sameRoom(socket.id, to))) return;
        io.to(to).emit("signal", { from: socket.id, data: payload.data });
      } catch (err) {
        console.error("[signaling] signal relay failed", err);
      }
    });

    socket.on("disconnect", async () => {
      try {
        const left = await rooms.leave(socket.id);
        if (left) socket.to(left.slug).emit("peer-left", { id: socket.id });
      } catch (err) {
        console.error("[signaling] disconnect cleanup failed", err);
      }
    });
  });

  return { httpServer, io };
}
