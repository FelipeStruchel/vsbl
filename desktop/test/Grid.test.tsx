// desktop/test/Grid.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Grid } from "../renderer/views/Grid.js";
import type { RemotePeer } from "../renderer/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false,
    sharing: false,
    username: "Anônimo",
    state: "new",
    metrics: { rttMs: null, fps: null, limitation: null },
    health: "connecting",
    stream: null,
    ...overrides,
  };
}

describe("Grid", () => {
  it("shows an empty message when nobody is sharing and I'm not either", () => {
    render(<Grid peers={new Map()} selfStream={null} selfUsername="" />);
    expect(screen.getByText("Ninguém está compartilhando a tela ainda.")).toBeInTheDocument();
  });

  it("renders one tile per peer with a stream, labeled with their username", () => {
    const stream = {} as MediaStream;
    const peers = new Map([
      ["peer-1", fakePeer({ username: "Ana", sharing: true, stream })],
      ["peer-2", fakePeer({ username: "Bruno", sharing: false, stream: null })], // not sharing -- no tile
    ]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.queryByText("Bruno")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("includes my own tile, marked as me, when I'm sharing", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="Ana" />);
    expect(screen.getByText("Ana (você)")).toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("falls back to Anônimo for my own tile label when I have no username set", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="" />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });
});
