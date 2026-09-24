// web/test/ControlsBar.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ControlsBar } from "../src/views/ControlsBar.js";

function renderBar(overrides: Partial<Parameters<typeof ControlsBar>[0]> = {}) {
  const props = {
    isMobile: false,
    selfSharing: false,
    audioMuted: true,
    isFullscreen: false,
    onToggleMute: vi.fn(),
    onToggleFullscreen: vi.fn(),
    onShare: vi.fn(),
    onSwitchSource: vi.fn(),
    onStop: vi.fn(),
    ...overrides,
  };
  render(<ControlsBar {...props} />);
  return props;
}

describe("ControlsBar", () => {
  it("always shows mute and fullscreen, on mobile too", () => {
    renderBar({ isMobile: true });
    expect(screen.getByLabelText("Ativar áudio")).toBeInTheDocument();
    expect(screen.getByLabelText("Tela cheia")).toBeInTheDocument();
  });

  it("shows Compartilhar on desktop when not sharing", () => {
    renderBar({ isMobile: false, selfSharing: false });
    expect(screen.getByText("Compartilhar")).toBeInTheDocument();
  });

  it("shows Trocar fonte and Parar on desktop when sharing, not Compartilhar", () => {
    renderBar({ isMobile: false, selfSharing: true });
    expect(screen.getByText("Trocar fonte")).toBeInTheDocument();
    expect(screen.getByText("Parar")).toBeInTheDocument();
    expect(screen.queryByText("Compartilhar")).not.toBeInTheDocument();
  });

  it("hides Compartilhar, Trocar fonte and Parar on mobile regardless of sharing state", () => {
    renderBar({ isMobile: true, selfSharing: true });
    expect(screen.queryByText("Compartilhar")).not.toBeInTheDocument();
    expect(screen.queryByText("Trocar fonte")).not.toBeInTheDocument();
    expect(screen.queryByText("Parar")).not.toBeInTheDocument();
  });

  it("reflects audioMuted/isFullscreen in the button labels", () => {
    renderBar({ audioMuted: false, isFullscreen: true });
    expect(screen.getByLabelText("Silenciar")).toBeInTheDocument();
    expect(screen.getByLabelText("Sair da tela cheia")).toBeInTheDocument();
  });

  it("calls onToggleMute, onToggleFullscreen, onShare, onSwitchSource, onStop when clicked", () => {
    const props = renderBar({ selfSharing: true });
    fireEvent.click(screen.getByLabelText("Ativar áudio"));
    fireEvent.click(screen.getByLabelText("Tela cheia"));
    fireEvent.click(screen.getByText("Trocar fonte"));
    fireEvent.click(screen.getByText("Parar"));
    expect(props.onToggleMute).toHaveBeenCalledTimes(1);
    expect(props.onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(props.onSwitchSource).toHaveBeenCalledTimes(1);
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });
});
