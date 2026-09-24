// web/test/ParticipantsPanel.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ParticipantsPanel } from "../src/views/ParticipantsPanel.js";
import type { RemotePeer } from "../src/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false, sharing: false, username: "Anônimo", stream: null,
    state: "connected", metrics: { rttMs: null, fps: null, limitation: null },
    ...overrides,
  };
}

describe("ParticipantsPanel", () => {
  it("renders nothing when closed", () => {
    const { container } = render(
      <ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open={false} onClose={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("lists self and each peer with username and a sharing badge", () => {
    const peers = new Map([["p1", fakePeer({ username: "Ana", sharing: true })]]);
    render(<ParticipantsPanel peers={peers} selfUsername="Bruno" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("Bruno (você)")).toBeInTheDocument();
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.getAllByText("compartilhando")).toHaveLength(1);
  });

  it("shows a sharing badge for me too when I'm sharing", () => {
    render(<ParticipantsPanel peers={new Map()} selfUsername="Ana" selfSharing open onClose={vi.fn()} />);
    expect(screen.getAllByText("compartilhando")).toHaveLength(1);
  });

  it("falls back to Anônimo for an empty self username", () => {
    render(<ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });

  it("translates a peer's connection state to a Portuguese label", () => {
    const peers = new Map([["p1", fakePeer({ username: "Ana", state: "disconnected" })]]);
    render(<ParticipantsPanel peers={peers} selfUsername="" selfSharing={false} open onClose={vi.fn()} />);
    expect(screen.getByText("reconectando")).toBeInTheDocument();
  });

  it("calls onClose when the close button is clicked", () => {
    const onClose = vi.fn();
    render(<ParticipantsPanel peers={new Map()} selfUsername="" selfSharing={false} open onClose={onClose} />);
    fireEvent.click(screen.getByLabelText("Fechar"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
