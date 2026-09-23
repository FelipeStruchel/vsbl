import { io, type Socket } from "socket.io-client";
import type {
  RoomJoined, PeerJoined, PeerLeft, PeerSharing, PeerStoppedSharing, SignalMsg, ErrorMsg,
} from "./protocol.js";

type Handlers = {
  "room-joined": (m: RoomJoined) => void;
  "peer-joined": (m: PeerJoined) => void;
  "peer-left": (m: PeerLeft) => void;
  "peer-sharing": (m: PeerSharing) => void;
  "peer-stopped-sharing": (m: PeerStoppedSharing) => void;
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

  /** No more asPresenter -- joining a room never carries a role (spec 3:
   * sharing is a live toggle, not a join-time grant). username is whatever
   * the caller currently has (its saved value, or a freshly edited one);
   * omitted entirely when undefined, so a caller with nothing new to say
   * never overwrites what the session already has saved
   * (signaling/src/rooms.ts's upsert keeps the existing value on a null
   * username). */
  joinRoom(slug: string, password?: string, username?: string): void {
    this.socket.emit("join-room", {
      slug,
      clientId: this.clientId,
      ...(password !== undefined ? { password } : {}),
      ...(username !== undefined ? { username } : {}),
    });
  }
  /** Tells the server this peer is presenting now, or has stopped. Any
   * connected peer may call these at any time -- there is no permission
   * check, no join-time role (spec 3 §2/§3). */
  startSharing(): void { this.socket.emit("start-sharing"); }
  stopSharing(): void { this.socket.emit("stop-sharing"); }
  signal(to: string, data: unknown): void { this.socket.emit("signal", { to, data }); }
}
