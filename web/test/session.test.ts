// web/test/session.test.ts
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createStore } from "../src/state/store.js";

// (...args: any[]) rather than (m: any) so zero-arg callbacks
// (onConnect/onReconnect) can be invoked below without a strict-mode arity
// mismatch -- Signaling's real onConnect/onReconnect take no payload.
const handlers: Record<string, (...args: any[]) => void> = {};
const signalingInstance = {
  connect: vi.fn(),
  disconnect: vi.fn(),
  on: vi.fn((event: string, cb: (m: any) => void) => { handlers[event] = cb; }),
  onConnect: vi.fn((cb: () => void) => { handlers["__connect"] = cb; }),
  onReconnect: vi.fn((cb: () => void) => { handlers["__reconnect"] = cb; }),
  onDisconnect: vi.fn((cb: (r: string) => void) => { handlers["__disconnect"] = cb; }),
  onConnectError: vi.fn((cb: () => void) => { handlers["__connectError"] = cb; }),
  joinRoom: vi.fn(),
  startSharing: vi.fn(),
  stopSharing: vi.fn(),
  signal: vi.fn(),
};

vi.mock("../src/signaling.js", () => ({
  // Must be a real `function`, not an arrow function: Vitest 4's mock
  // constructor path uses Reflect.construct(implementation, ...), and arrow
  // functions have no [[Construct]] -- an arrow here throws "is not a
  // constructor" on every `new Signaling(...)` (@vitest/spy/dist/index.js).
  Signaling: vi.fn().mockImplementation(function () {
    return signalingInstance;
  }),
}));

vi.mock("../src/host.js", () => ({
  startCapture: vi.fn().mockResolvedValue({
    getVideoTracks: () => [{}],
    getAudioTracks: () => [],
  }),
  switchVideoSource: vi.fn(),
  getActiveStream: vi.fn(() => null),
  stopCapture: vi.fn(),
  onCaptureEnded: vi.fn(),
}));

import { createSession } from "../src/services/session.js";
import * as host from "../src/host.js";

// jsdom implements no WebRTC APIs at all (no global RTCPeerConnection) --
// PeerHub is deliberately left unmocked in this suite (its internals are
// Review Focus items #3/#4, verified manually against a real browser in
// Task 13), so the "already sharing" reconnect test below drives a real
// PeerHub into a real RTCPeerConnection via room-joined's re-offer branch.
// This stub is just enough surface for PeerHub.offer() to resolve instead
// of throwing inside a fire-and-forget call (which would otherwise surface
// as an unhandled rejection and fail the whole run) -- it asserts nothing
// about connection behavior.
class FakeRTCPeerConnection {
  onicecandidate: ((e: any) => void) | null = null;
  ontrack: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  connectionState = "new";
  localDescription: any = null;
  constructor(_config: any) {}
  getSenders() { return [] as any[]; }
  addTrack() {}
  getTransceivers() { return [] as any[]; }
  async createOffer() { return {} as any; }
  async setLocalDescription() {}
  async getStats() { return new Map(); }
  close() {}
}
(globalThis as any).RTCPeerConnection = FakeRTCPeerConnection;

const QUALITY_1080P = { id: "1080p", label: "Full HD (1080p)", width: 1920, height: 1080 };

beforeEach(() => {
  vi.clearAllMocks();
  for (const key of Object.keys(handlers)) delete handlers[key];
  (host.getActiveStream as any).mockReturnValue(null);
});

describe("createSession", () => {
  it("a fresh owner sees shareSetupOpen after room-joined, not cancelable", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: true,
      peers: [], iceServers: [],
    });
    const s = store.getSnapshot();
    expect(s.entered).toBe(true);
    expect(s.isOwner).toBe(true);
    expect(s.shareSetupOpen).toBe(true);
    expect(s.shareSetupCancelable).toBe(false);
  });

  it("a viewer (not owner) enters straight into the live room, no share setup", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Bruno");
    handlers["room-joined"]({
      selfId: "self", isOwner: false, username: "Bruno", roomCreated: false,
      peers: [{ id: "p1", isOwner: true, sharing: true, username: "Ana" }],
      iceServers: [],
    });
    const s = store.getSnapshot();
    expect(s.entered).toBe(true);
    expect(s.shareSetupOpen).toBe(false);
    expect(s.peers.get("p1")?.username).toBe("Ana");
  });

  it("reconnecting while already sharing re-announces start-sharing without reopening share setup", () => {
    (host.getActiveStream as any).mockReturnValue({
      getVideoTracks: () => [{}],
      getAudioTracks: () => [],
      // room-joined's reconnect-mid-share branch calls the real (unmocked)
      // PeerHub.offer(), which reads stream.getTracks() -- needed on this
      // fake stream too, unlike the other tests' fakes which never reach it.
      getTracks: () => [],
    });
    const store = createStore();
    store.patch({ selfSharing: true });
    createSession(store, "client-1").joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: false,
      peers: [{ id: "p1", isOwner: false, sharing: false, username: "Bruno" }],
      iceServers: [],
    });
    expect(signalingInstance.startSharing).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().shareSetupOpen).toBe(false);
    expect(store.getSnapshot().selfSharing).toBe(true);
  });

  it("password-required sets gateStep to password with no error text yet", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "password-required", message: "senha necessária" });
    const s = store.getSnapshot();
    expect(s.gateStep).toBe("password");
    expect(s.passwordError).toBeNull();
    expect(s.joining).toBe(false);
  });

  it("password-incorrect sets a visible error, and retryWithPassword resubmits on the same socket", () => {
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "password-incorrect", message: "senha incorreta" });
    expect(store.getSnapshot().passwordError).toBe("senha incorreta");

    session.retryWithPassword("s3cr3t");
    expect(signalingInstance.joinRoom).toHaveBeenCalledWith("menta-sofa", "s3cr3t", undefined);
    expect(store.getSnapshot().joining).toBe(true);
    // Reuses the existing Signaling instance -- does not create a new socket.
    expect(signalingInstance.connect).toHaveBeenCalledTimes(1);
  });

  it("a non-password error surfaces on state.error without touching gateStep", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "room-full", message: "sala cheia" });
    const s = store.getSnapshot();
    expect(s.error).toBe("sala cheia");
    expect(s.gateStep).toBe("username");
  });

  it("a non-password error is cleared when joinRoom is retried (final review Important #2)", () => {
    // Without this, a stale "sala cheia" banner would survive a successful
    // retry -- no component ever sets state.error back to null on its own.
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa");
    handlers["error-msg"]({ code: "room-full", message: "sala cheia" });
    expect(store.getSnapshot().error).toBe("sala cheia");

    session.joinRoom("menta-sofa");
    expect(store.getSnapshot().error).toBeNull();
  });

  it("a peer joining while I'm already sharing is recorded (offer is PeerHub's job, out of scope here)", async () => {
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: true,
      peers: [], iceServers: [],
    });
    await session.startSharing(QUALITY_1080P as any, 30);

    handlers["peer-joined"]({ id: "p2", isOwner: false, sharing: false, username: "Carla" });
    expect(store.getSnapshot().peers.get("p2")?.username).toBe("Carla");
  });

  it("stopSharing does not close connections to peers who are sending me their own stream", () => {
    const store = createStore();
    store.updatePeer("p1", { stream: {} as MediaStream, sharing: true });
    // `signaling` is only created by joinRoom() (see services/session.ts and
    // its desktop counterpart) -- join first so stopSharing() has a live
    // socket to announce on, same as any real caller of this API.
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa");
    session.stopSharing();
    // The peer's inbound stream must survive -- only my own capture and
    // announcement stop (spec 3: "parar de compartilhar mantém a pessoa na
    // sala, vendo os outros").
    expect(store.getSnapshot().peers.get("p1")?.stream).not.toBeNull();
    expect(signalingInstance.stopSharing).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().selfSharing).toBe(false);
  });

  it("switchSource catches a rejected switchVideoSource instead of throwing (final review Important #3)", async () => {
    const store = createStore();
    const session = createSession(store, "client-1");
    session.joinRoom("menta-sofa", undefined, "Ana");
    handlers["room-joined"]({
      selfId: "self", isOwner: true, username: "Ana", roomCreated: true,
      peers: [], iceServers: [],
    });
    await session.startSharing(QUALITY_1080P as any, 30);

    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    (host.switchVideoSource as any).mockRejectedValueOnce(new Error("picker canceled"));

    // Must resolve, not reject -- LiveRoom.tsx's onSwitchSource discards
    // this promise with `void` and attaches no .catch of its own, so an
    // unhandled rejection here would otherwise fail the whole page.
    await expect(session.switchSource()).resolves.toBeUndefined();
    expect(consoleError).toHaveBeenCalledWith("switchVideoSource failed:", expect.any(Error));
    consoleError.mockRestore();
  });

  it("socket disconnect/reconnect drives status", () => {
    const store = createStore();
    createSession(store, "client-1").joinRoom("menta-sofa");
    handlers["__disconnect"]("transport close");
    expect(store.getSnapshot().status).toBe("reconnecting");
    handlers["__reconnect"]();
    expect(store.getSnapshot().status).toBe("online");
  });
});
