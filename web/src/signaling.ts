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
  /** Stable for this instance's whole lifetime, unlike socket.id (a new one
   * is assigned on every reconnect) -- lets the server recognize a
   * returning peer as the same one and keep their room role (see
   * signaling/src/rooms.ts). */
  private clientId = crypto.randomUUID();

  constructor(url: string) {
    this.socket = io(url, { path: "/socket.io/", autoConnect: false });
  }

  connect(): void { this.socket.connect(); }
  disconnect(): void { this.socket.disconnect(); }
  onConnect(cb: () => void): void { this.socket.on("connect", cb); }
  onReconnect(cb: () => void): void { this.socket.io.on("reconnect", cb); }
  /** The underlying socket dropped (network loss, server restart, ...). */
  onDisconnect(cb: (reason: string) => void): void { this.socket.on("disconnect", cb); }
  /** A connection attempt (initial or a reconnect attempt) failed. */
  onConnectError(cb: (err: Error) => void): void { this.socket.on("connect_error", cb); }
  /** socket.io-client's manager is about to retry; fires repeatedly while
   * reconnecting, before either a successful "reconnect" or giving up. */
  onReconnectAttempt(cb: (attempt: number) => void): void { this.socket.io.on("reconnect_attempt", cb); }

  on<K extends keyof Handlers>(event: K, cb: Handlers[K]): void {
    this.socket.on(event as string, cb as (...args: unknown[]) => void);
  }

  joinRoom(slug: string, password?: string): void {
    this.socket.emit(
      "join-room",
      password === undefined
        ? { slug, clientId: this.clientId }
        : { slug, password, clientId: this.clientId },
    );
  }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
