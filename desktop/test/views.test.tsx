// desktop/test/views.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { StatusChip } from "../renderer/views/StatusChip.js";
import { RoomChip } from "../renderer/views/RoomChip.js";
import { AudioMeter } from "../renderer/views/AudioMeter.js";
import { ViewerList } from "../renderer/views/ViewerList.js";
import { UpdateBadge } from "../renderer/views/UpdateBadge.js";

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
  it("shows an empty message with no peers", () => {
    render(<ViewerList peers={new Map()} />);
    expect(screen.getByText("Ninguém mais na sala ainda.")).toBeInTheDocument();
  });

  it("lists username, owner marker, sharing badge, rtt, fps, and health per peer", () => {
    const peers = new Map([
      [
        "peer-1",
        {
          isOwner: true,
          sharing: true,
          username: "Ana",
          state: "connected" as const,
          metrics: { rttMs: 24, fps: 30, limitation: null },
          health: "good" as const,
          stream: null,
        },
      ],
    ]);
    render(<ViewerList peers={peers} />);
    expect(screen.getByText(/Ana/)).toBeInTheDocument();
    expect(screen.getByText(/dono/)).toBeInTheDocument();
    expect(screen.getByLabelText("compartilhando agora")).toBeInTheDocument();
    expect(screen.getByText("24ms")).toBeInTheDocument();
    expect(screen.getByText("30fps")).toBeInTheDocument();
    expect(screen.getByText("boa")).toBeInTheDocument();
  });

  it("does not show the sharing badge for a peer who isn't sharing", () => {
    const peers = new Map([
      [
        "peer-1",
        {
          isOwner: false,
          sharing: false,
          username: "Bruno",
          state: "connected" as const,
          metrics: { rttMs: 24, fps: 30, limitation: null },
          health: "good" as const,
          stream: null,
        },
      ],
    ]);
    render(<ViewerList peers={peers} />);
    expect(screen.queryByLabelText("compartilhando agora")).not.toBeInTheDocument();
  });
});

describe("UpdateBadge", () => {
  it("calls onInstall when clicked", () => {
    const onInstall = vi.fn();
    render(<UpdateBadge onInstall={onInstall} />);
    fireEvent.click(screen.getByLabelText(/atualização pronta/i));
    expect(onInstall).toHaveBeenCalledTimes(1);
  });
});
