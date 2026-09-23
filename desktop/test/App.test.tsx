// desktop/test/App.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { App } from "../renderer/app/App.js";
import type { SessionApi } from "../renderer/services/session.js";
import type { CaptureApi } from "../renderer/services/capture.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    ensureLocalRoom: vi.fn(() => "abc123"),
    joinRoom: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    connect: vi.fn().mockResolvedValue({ slug: "abc123", url: "https://example.test/room/abc123" }),
    offerStreamToAllPeers: vi.fn(),
    replaceVideoTrack: vi.fn().mockResolvedValue(undefined),
    stopSharing: vi.fn(),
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
    setPrefs: vi.fn().mockResolvedValue({}),
  };
});

describe("App", () => {
  it("goes from setup to the compact live panel on a successful 'Ir ao vivo'", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(store.getSnapshot().mode).toBe("compact");
    expect(session.connect).toHaveBeenCalledTimes(1);
    expect(capture.startShare).toHaveBeenCalledTimes(1);
    expect(session.offerStreamToAllPeers).toHaveBeenCalledTimes(1);
    expect(window.vsblDesktop.setWindowMode).toHaveBeenCalledWith("compact");
  });

  it("leaves no room open when capture fails on a room this action just opened", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture({ startShare: vi.fn().mockRejectedValue(new Error("getUserMedia negado")) });
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(session.leaveRoom).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().error).toMatch(/getUserMedia negado/);
  });

  it("does not reconnect on 'Ir ao vivo' if a room is already open (post-Parar re-share)", async () => {
    const store = createStore();
    store.patch({ url: "https://example.test/room/abc123", roomName: "menta-pipoca" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(session.connect).not.toHaveBeenCalled();
  });

  it("Trocar tela switches to the source picker without leaving the live phase's room state, and Cancelar returns to live", async () => {
    const store = createStore();
    store.patch({ phase: "live", mode: "expanded", url: "https://example.test/room/abc123", roomName: "menta-pipoca" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Trocar tela"));
    expect(store.getSnapshot().phase).toBe("switching");
    await waitFor(() => screen.getByText("Confirmar"));

    fireEvent.click(screen.getByText("Cancelar"));
    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(window.vsblDesktop.setWindowMode).toHaveBeenLastCalledWith("expanded"); // restored, not reset to compact
  });

  it("Parar stops capture and the session, and returns to setup", async () => {
    const store = createStore();
    store.patch({ phase: "live", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Parar"));
    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });

  it("notifies the main process of every phase change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenCalledWith("setup");

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(window.vsblDesktop.notifyPhaseChanged).toHaveBeenLastCalledWith("live"));
  });

  it("stops sharing when the main process reports the global stop hotkey", async () => {
    let hotkeyCb: (() => void) | null = null;
    (window as any).vsblDesktop.onStopHotkey = vi.fn((cb: () => void) => {
      hotkeyCb = cb;
      return () => {};
    });
    const store = createStore();
    store.patch({ phase: "live", mode: "compact" });
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    expect(hotkeyCb).not.toBeNull();
    hotkeyCb!();
    await waitFor(() => expect(store.getSnapshot().phase).toBe("setup"));
    expect(capture.stopShare).toHaveBeenCalledTimes(1);
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });

  it("persists quality/fps/excludePid/alwaysOnTop to prefs.json whenever any of them change", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);
    (window.vsblDesktop.setPrefs as ReturnType<typeof vi.fn>).mockClear();

    store.patch({ fps: 60 });
    await waitFor(() =>
      expect(window.vsblDesktop.setPrefs).toHaveBeenLastCalledWith({
        qualityId: store.getSnapshot().qualityId,
        fps: 60,
        excludePid: store.getSnapshot().excludePid,
        alwaysOnTop: store.getSnapshot().alwaysOnTop,
      }),
    );
  });

  it("joins an existing room by link instead of creating a new one, in join mode", async () => {
    const store = createStore();
    const session = fakeSession();
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar com um link"));
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() => expect(store.getSnapshot().phase).toBe("live"));
    expect(session.joinRoom).toHaveBeenCalledWith("abcdefghijkl", undefined, true, true);
    expect(session.connect).not.toHaveBeenCalled();
  });

  it("shows a distinct error when the pasted link's room doesn't exist yet", async () => {
    const store = createStore();
    const session = fakeSession({
      joinRoom: vi.fn().mockRejectedValue(new Error("Nenhuma sala com esse link foi encontrada; uma nova foi criada.")),
    });
    const capture = fakeCapture();
    render(<App store={store} session={session} capture={capture} />);

    fireEvent.click(screen.getByText("Entrar com um link"));
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));

    await waitFor(() =>
      expect(store.getSnapshot().error).toBe("Nenhuma sala com esse link foi encontrada; uma nova foi criada."),
    );
    expect(store.getSnapshot().phase).toBe("setup");
  });
});
