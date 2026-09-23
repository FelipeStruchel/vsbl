// desktop/test/LivePanel.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { LivePanel } from "../renderer/views/LivePanel.js";
import type { CaptureApi } from "../renderer/services/capture.js";

beforeEach(() => {
  // AudioMeter's rAF loop subscribes to this (final-review fix #5); LivePanel
  // renders AudioMeter unconditionally, so any render needs the bridge mocked.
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

describe("LivePanel", () => {
  it("hides the viewer list and preview in compact mode", () => {
    const store = createStore();
    store.patch({ mode: "compact", roomName: "menta-pipoca", connection: "online" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
    expect(document.querySelector("video")).not.toBeInTheDocument();
    expect(screen.getByText("no ar")).toBeInTheDocument();
  });

  it("shows the viewer list and preview in expanded mode", () => {
    const store = createStore();
    store.patch({ mode: "expanded", roomName: "menta-pipoca", connection: "online" });
    store.updateViewer("peer-1", { state: "connected", health: "good" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(document.querySelector("video")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });

  it("shows the worst viewer health in the summary when it's not good", () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    store.updateViewer("peer-1", { state: "connected", health: "weak" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    expect(screen.getByText(/sinal fraca/)).toBeInTheDocument();
  });

  it("wires Trocar tela / Parar / expand buttons to their callbacks", () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    const onTrocarTela = vi.fn();
    const onParar = vi.fn();
    const onToggleExpand = vi.fn();
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={onTrocarTela} onParar={onParar} onToggleExpand={onToggleExpand} />);
    fireEvent.click(screen.getByText("Trocar tela"));
    fireEvent.click(screen.getByText("Parar"));
    fireEvent.click(screen.getByLabelText("expandir"));
    expect(onTrocarTela).toHaveBeenCalledTimes(1);
    expect(onParar).toHaveBeenCalledTimes(1);
    expect(onToggleExpand).toHaveBeenCalledTimes(1);
  });

  it("toggles mute through capture.setMuted based on current audio status", () => {
    const store = createStore();
    store.patch({ mode: "compact", audio: { status: "on" } });
    const setMuted = vi.fn();
    render(
      <LivePanel store={store} capture={fakeCapture({ setMuted })} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />,
    );
    fireEvent.click(screen.getByLabelText("silenciar áudio"));
    expect(setMuted).toHaveBeenCalledWith(true);
  });

  it("toggles always-on-top through the main process and the store", async () => {
    const store = createStore();
    store.patch({ mode: "compact" });
    render(<LivePanel store={store} capture={fakeCapture()} onTrocarTela={() => {}} onParar={() => {}} onToggleExpand={() => {}} />);
    fireEvent.click(screen.getByLabelText("sempre no topo"));
    await waitFor(() => expect(store.getSnapshot().alwaysOnTop).toBe(true));
    expect(window.vsblDesktop.setAlwaysOnTop).toHaveBeenCalledWith(true);
  });
});
