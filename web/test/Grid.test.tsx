// web/test/Grid.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { Grid } from "../src/views/Grid.js";
import type { RemotePeer } from "../src/state/store.js";

function fakePeer(overrides: Partial<RemotePeer> = {}): RemotePeer {
  return {
    isOwner: false,
    sharing: false,
    username: "Anônimo",
    stream: null,
    state: "new",
    metrics: { rttMs: null, fps: null, limitation: null },
    ...overrides,
  };
}

describe("Grid", () => {
  it("shows an empty message when nobody is sharing and I'm not either", () => {
    render(<Grid peers={new Map()} selfStream={null} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Ninguém está compartilhando a tela ainda.")).toBeInTheDocument();
  });

  it("renders one tile per peer with a stream, labeled with their username", () => {
    const stream = {} as MediaStream;
    const peers = new Map([
      ["peer-1", fakePeer({ username: "Ana", sharing: true, stream })],
      ["peer-2", fakePeer({ username: "Bruno", sharing: false, stream: null })],
    ]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
    expect(screen.queryByText("Bruno")).not.toBeInTheDocument();
    expect(document.querySelectorAll(".grid-tile")).toHaveLength(1);
  });

  it("includes my own tile, always muted regardless of audioMuted", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="Ana" audioMuted={false} />);
    expect(screen.getByText("Ana (você)")).toBeInTheDocument();
    const video = document.querySelector('[data-peer="self"] video') as HTMLVideoElement;
    expect(video.muted).toBe(true);
  });

  it("falls back to Anônimo for my own tile label when I have no username set", () => {
    const stream = {} as MediaStream;
    render(<Grid peers={new Map()} selfStream={stream} selfUsername="" audioMuted={true} />);
    expect(screen.getByText("Anônimo (você)")).toBeInTheDocument();
  });

  it("applies audioMuted to remote peer tiles, not to my own", () => {
    const stream = {} as MediaStream;
    const peers = new Map([["peer-1", fakePeer({ sharing: true, stream, username: "Ana" })]]);
    render(<Grid peers={peers} selfStream={null} selfUsername="" audioMuted={false} />);
    const video = document.querySelector('[data-peer="peer-1"] video') as HTMLVideoElement;
    expect(video.muted).toBe(false);
  });
});
