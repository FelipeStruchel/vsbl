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
