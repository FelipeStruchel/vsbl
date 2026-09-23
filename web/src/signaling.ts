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

  /** clientId is resolved by the caller (web: localStorage via
   * client-id.ts, desktop: userData/session.json via IPC) instead of
   * generated here -- lets each platform decide where the identity lives
   * while this class stays platform-agnostic (spec 2 §5.1). */
  constructor(url: string, private clientId: string) {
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

  /** asPresenter is only ever sent (as `true`) by the desktop app joining a
   * room it didn't create (spec 2 §6.5) -- web/src/main.ts never passes it,
   * so a plain viewer's join-room payload is unchanged from before. */
  joinRoom(slug: string, password?: string, asPresenter?: boolean): void {
    this.socket.emit("join-room", {
      slug,
      clientId: this.clientId,
      ...(password !== undefined ? { password } : {}),
      ...(asPresenter ? { asPresenter: true } : {}),
    });
  }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
