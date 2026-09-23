// desktop/test/LivePanel.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { LivePanel } from "../renderer/views/LivePanel.js";
import type { CaptureApi } from "../renderer/services/capture.js";

beforeEach(() => {
  (window as any).vsblDesktop = {
    copyToClipboard: vi.fn(),
    onVisibilityChange: vi.fn(() => () => {}),
    setAlwaysOnTop: vi.fn().mockResolvedValue(true),
  };
});

function fakeCapture(overrides: Partial<CaptureApi> = {}): CaptureApi {
  return {
    startShare: vi.fn(),
    switchSource: vi.fn(),
    stopShare: vi.fn(),
    getActiveStream: () => null,
    setMuted: vi.fn(),
    getAudioLevelRef: () => ({ current: { rms: 0, peak: 0, fraction: 0 } }),
    ...overrides,
  } as CaptureApi;
}

const noop = () => {};

describe("LivePanel -- compact mode never shows the grid or the participant list", () => {
  it("renders neither Grid nor ViewerList in compact mode, sharing or not", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing" });
    store.updatePeer("peer-1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(document.querySelector(".grid")).not.toBeInTheDocument();
    expect(document.querySelector(".viewer-list")).not.toBeInTheDocument();
  });

  it("shows only 'Compartilhar tela' when idle, and 'Trocar tela' + 'Parar' when sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "idle" });
    const { rerender } = render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.getByText("Compartilhar tela")).toBeInTheDocument();
    expect(screen.queryByText("Parar")).not.toBeInTheDocument();

    store.patch({ sharingPhase: "sharing" });
    rerender(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.getByText("Trocar tela")).toBeInTheDocument();
    expect(screen.getByText("Parar")).toBeInTheDocument();
  });
});

describe("LivePanel -- expanded mode shows the grid and participant list", () => {
  it("renders Grid and ViewerList", () => {
    const store = createStore();
    store.patch({ mode: "expanded" });
    store.updatePeer("peer-1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    const grid = document.querySelector(".grid");
    const viewerList = document.querySelector(".viewer-list");
    expect(grid).toBeInTheDocument();
    expect(viewerList).toBeInTheDocument();
    // "Ana" is sharing, so she legitimately appears twice (grid tile +
    // participant list) -- scope each check to its own container instead of
    // asserting a single global match.
    expect(within(grid as HTMLElement).getByText("Ana")).toBeInTheDocument();
    expect(within(viewerList as HTMLElement).getByText("Ana")).toBeInTheDocument();
  });

  it("passes my own active stream into the grid when I'm sharing", () => {
    const store = createStore();
    store.patch({ mode: "expanded", sharingPhase: "sharing", username: "Bruno" });
    const stream = {} as MediaStream;
    render(
      <LivePanel
        store={store}
        capture={fakeCapture({ getActiveStream: () => stream })}
        onShareOrSwitch={noop}
        onParar={noop}
        onSair={noop}
        onToggleExpand={noop}
      />,
    );
    expect(screen.getByText("Bruno (você)")).toBeInTheDocument();
  });
});

describe("LivePanel -- actions", () => {
  it("wires Compartilhar/Trocar, Parar, Sair, and expand toggle to their callbacks", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing" });
    const onShareOrSwitch = vi.fn();
    const onParar = vi.fn();
    const onSair = vi.fn();
    const onToggleExpand = vi.fn();
    render(
      <LivePanel
        store={store}
        capture={fakeCapture()}
        onShareOrSwitch={onShareOrSwitch}
        onParar={onParar}
        onSair={onSair}
        onToggleExpand={onToggleExpand}
      />,
    );
    fireEvent.click(screen.getByText("Trocar tela"));
    fireEvent.click(screen.getByText("Parar"));
    fireEvent.click(screen.getByText("Sair"));
    fireEvent.click(screen.getByLabelText("expandir"));
    expect(onShareOrSwitch).toHaveBeenCalledTimes(1);
    expect(onParar).toHaveBeenCalledTimes(1);
    expect(onSair).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("toggles mute through capture.setMuted based on current audio status, only while sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "sharing", audio: { status: "on" } });
    const setMuted = vi.fn();
    render(
      <LivePanel
        store={store}
        capture={fakeCapture({ setMuted })}
        onShareOrSwitch={noop}
        onParar={noop}
        onSair={noop}
        onToggleExpand={noop}
      />,
    );
    fireEvent.click(screen.getByLabelText("silenciar áudio"));
    expect(setMuted).toHaveBeenCalledWith(true);
  });

  it("does not show the audio meter at all when not sharing", () => {
    const store = createStore();
    store.patch({ mode: "compact", sharingPhase: "idle" });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    expect(screen.queryByLabelText("silenciar áudio")).not.toBeInTheDocument();
  });

  it("toggles always-on-top through the main process and the store", async () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    render(
      <LivePanel store={store} capture={fakeCapture()} onShareOrSwitch={noop} onParar={noop} onSair={noop} onToggleExpand={noop} />,
    );
    fireEvent.click(screen.getByLabelText("sempre no topo"));
    await waitFor(() => expect(store.getSnapshot().alwaysOnTop).toBe(true));
    expect(window.vsblDesktop.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });
});
