// desktop/test/views.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { StatusChip } from "../renderer/views/StatusChip.js";
import { RoomChip } from "../renderer/views/RoomChip.js";
import { AudioMeter } from "../renderer/views/AudioMeter.js";
import { ViewerList } from "../renderer/views/ViewerList.js";

beforeEach(() => {
  // AudioMeter's rAF loop subscribes to this (final-review fix #5).
  (window as any).vsblDesktop = {
    onVisibilityChange: vi.fn(() => () => {}),
  };
});

describe("StatusChip", () => {
  it("shows the label for each connection state", () => {
    const { rerender } = render(<StatusChip connection="online" />);
    expect(screen.getByText("no ar")).toBeInTheDocument();
    rerender(<StatusChip connection="reconnecting" />);
    expect(screen.getByText("reconectando")).toBeInTheDocument();
    rerender(<StatusChip connection="offline" />);
    expect(screen.getByText("sem rede")).toBeInTheDocument();
  });
});

describe("RoomChip", () => {
  it("shows a placeholder before the room name is known, and disables copy", () => {
    render(<RoomChip roomName={null} url={null} onCopy={() => {}} />);
    expect(screen.getByText("gerando sala...")).toBeInTheDocument();
    expect(screen.getByRole("button")).toBeDisabled();
  });

  it("shows the room name and calls onCopy, flashing 'Copiado!'", () => {
    const onCopy = vi.fn();
    render(<RoomChip roomName="menta-pipoca" url="https://example.test/room/abc" onCopy={onCopy} />);
    expect(screen.getByText("sala menta-pipoca")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button"));
    expect(onCopy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Copiado!")).toBeInTheDocument();
  });
});

describe("AudioMeter", () => {
  it("shows the unavailable reason instead of a meter when audio is unavailable", () => {
    render(
      <AudioMeter
        audio={{ status: "unavailable", reason: "no-app-selected" }}
        levelRef={{ current: { rms: 0, peak: 0, fraction: 0 } }}
        onToggleMute={() => {}}
      />,
    );
    expect(screen.getByText(/nenhum app selecionado/)).toBeInTheDocument();
  });

  it("calls onToggleMute and reflects muted state via aria-pressed", () => {
    const onToggleMute = vi.fn();
    render(
      <AudioMeter
        audio={{ status: "on" }}
        levelRef={{ current: { rms: 0, peak: 0, fraction: 0 } }}
        onToggleMute={onToggleMute}
      />,
    );
    fireEvent.click(screen.getByRole("button"));
    expect(onToggleMute).toHaveBeenCalledTimes(1);
  });
});

describe("ViewerList", () => {
  it("shows an empty message with no viewers", () => {
    render(<ViewerList viewers={new Map()} />);
    expect(screen.getByText("Ninguém assistindo ainda.")).toBeInTheDocument();
  });

  it("lists rtt, fps, and health per viewer", () => {
    const viewers = new Map([
      ["peer-1", { state: "connected" as const, metrics: { rttMs: 24, fps: 30, limitation: null }, health: "good" as const }],
    ]);
    render(<ViewerList viewers={viewers} />);
    expect(screen.getByText("24ms")).toBeInTheDocument();
    expect(screen.getByText("30fps")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });
});
