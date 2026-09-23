// desktop/test/App.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { App } from "../renderer/app/App.js";
import type { SessionApi } from "../renderer/services/session.js";
import type { CaptureApi } from "../renderer/services/capture.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    ensureLocalRoom: vi.fn(() => "abc123"),
    joinRoom: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    connect: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    startSharing: vi.fn(),
    stopSharing: vi.fn(),
    replaceVideoTrack: vi.fn().mockResolvedValue(undefined),
    leaveRoom: vi.fn(),
    ...overrides,
  };
}

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  const stream = { getAudioTracks: () => [] } as unknown as MediaStream;
  return {
    startShare: vi.fn().mockResolvedValue(stream),
    switchSource: vi.fn().mockResolvedValue(undefined),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  };
}

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([{ id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null }]),
    listCommsApps: vi.fn().mockResolvedValue([]),
    copyToClipboard: vi.fn(),
    setWindowMode: vi.fn().mockResolvedValue({ width: 0, height: 0 }),
    reportShareStarted: vi.fn(),
    reportShareFailed: vi.fn(),
    notifyPhaseChanged: vi.fn(),
    onStopHotkey: vi.fn(() => () => {}),
    onDeepLinkRoom: vi.fn(() => () => {}),
    onUpdateReady: vi.fn(() => () => {}),
    installUpdate: vi.fn(),
    setPrefs: vi.fn().mockResolvedValue({}),
  };
});

describe("App", () => {
  it("entering a room (create) lands in expanded, watching, not sharing", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar na sala"));
    await waitFor(() => expect(store.getSnapshot().roomPhase).toBe("in-room"));
    expect(store.getSnapshot().sharingPhase).toBe("idle");
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(session.connect).toHaveBeenCalledTimes(1);
    expect(capture.startShare).not.toHaveBeenCalled();
  });

  it("entering by link uses joinRoom with expectExisting, and surfaces its rejection", async () => {
    const store = createStore();
    const session = fakeSession({ joinRoom: vi.fn().mockRejectedValue(new Error("Nenhuma sala com esse link foi encontrada.")) });
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar com um link"));
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Entrar na sala"));

    await waitFor(() => expect(store.getSnapshot().error).toBe("Nenhuma sala com esse link foi encontrada."));
    expect(store.getSnapshot().roomPhase).toBe("not-in-room");
    expect(session.joinRoom).toHaveBeenCalledWith("abcdefghijkl", undefined, "", true);
  });

  it("pre-fills the entry screen's join field when a deep link arrives", async () => {
    let deepLinkCb: ((slug: string) => void) | null = null;
    (window as any).vsblDesktop.onDeepLinkRoom = vi.fn((cb: (slug: string) => void) => {
      deepLinkCb = cb;
      return () => {};
    });
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    expect(deepLinkCb).not.toBeNull();
    // Same reasoning as the act() note above: this fires a state update (and
    // a downstream useEffect in SetupView) from outside any React-managed
    // event, so it isn't guaranteed to have flushed by the next line
    // without act().
    act(() => deepLinkCb!("abcdefghijkl"));
    expect(screen.getByLabelText(/link ou código/i)).toHaveValue("abcdefghijkl");
  });

  it("shows the update badge once the main process reports a download finished, and installs on click", async () => {
    let updateReadyCb: (() => void) | null = null;
    (window as any).vsblDesktop.onUpdateReady = vi.fn((cb: () => void) => {
      updateReadyCb = cb;
      return () => {};
    });
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    expect(screen.queryByLabelText(/atualização pronta/i)).not.toBeInTheDocument();
    expect(updateReadyCb).not.toBeNull();
    act(() => updateReadyCb!());
    const badge = screen.getByLabelText(/atualização pronta/i);
    expect(badge).toBeInTheDocument();

    fireEvent.click(badge);
    expect(window.vsblDesktop.installUpdate).toHaveBeenCalledTimes(1);
  });

  it("Compartilhar tela from the room shows the source picker, then starts sharing and goes compact", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", mode: "expanded" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Compartilhar tela"));
    expect(store.getSnapshot().sharingPhase).toBe("switching");
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Compartilhar"));

    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
    expect(store.getSnapshot().mode).toBe("compact");
    expect(store.getSnapshot().roomPhase).toBe("in-room"); // never left
    expect(session.startSharing).toHaveBeenCalledTimes(1);
    expect(session.connect).not.toHaveBeenCalled(); // already in the room, no re-join
  });

  it("Trocar tela while already sharing returns to sharing (not idle) after confirming", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture({ getActiveStream: () => ({} as MediaStream) });
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    expect(store.getSnapshot().sharingPhase).toBe("switching");
    await waitFor(() => screen.getByText("Confirmar"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Confirmar"));

    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
    expect(capture.switchSource).toHaveBeenCalledTimes(1);
    expect(session.startSharing).not.toHaveBeenCalled(); // this was a switch, not a first share
  });

  it("Cancelar on the source picker returns to sharing if a share was already active, idle otherwise", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture({ getActiveStream: () => ({} as MediaStream) });
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    await waitFor(() => screen.getByText("Cancelar"));
    fireEvent.click(screen.getByText("Cancelar"));
    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("sharing"));
  });

  it("Parar stops the share but stays in the room, watching (mode goes to expanded)", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Parar"));
    await waitFor(() => expect(store.getSnapshot().sharingPhase).toBe("idle"));
    expect(store.getSnapshot().roomPhase).toBe("in-room"); // still in the room
    expect(store.getSnapshot().mode).toBe("expanded");
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
    expect(session.leaveRoom).not.toHaveBeenCalled();
  });

  it("Sair leaves the room entirely, stopping any active share first", async () => {
    const store = createStore();
    store.patch({ roomPhase: "in-room", sharingPhase: "sharing", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Sair"));
    await waitFor(() => expect(store.getSnapshot().roomPhase).toBe("not-in-room"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
    expect(session.leaveRoom).toHaveBeenCalledTimes(1);
  });

  it("persists the username to prefs.json once it's set on room entry", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    (window.vsblDesktop.setPrefs as ReturnType<typeof vi.fn>).mockClear();

    fireEvent.change(screen.getByLabelText(/seu nome/i), { target: { value: "Ana" } });
    fireEvent.click(screen.getByText("Entrar na sala"));

    await waitFor(() =>
      expect(window.vsblDesktop.setPrefs).toHaveBeenCalledWith(
        expect.objectContaining({ username: "Ana" }),
      ),
    );
  });

  it("notifies the main process of every sharingPhase change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenCalledWith("idle");

    // Unlike every other store.patch() in this file (all called before the
    // initial render), this one mutates a store the component already
    // subscribed to -- useSyncExternalStore's re-render from that
    // subscription isn't guaranteed to have flushed synchronously by the
    // time the very next line queries the DOM, so it's wrapped in act()
    // (verified: without this, the query below intermittently still sees
    // the pre-patch tree).
    act(() => store.patch({ roomPhase: "in-room", mode: "expanded" }));
    fireEvent.click(screen.getByText("Compartilhar tela"));
    await waitFor(() => expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenLastCalledWith("switching"));
  });
});
