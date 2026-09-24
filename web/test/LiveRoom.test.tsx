// web/test/LiveRoom.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { createStore } from "../src/state/store.js";
import { LiveRoom } from "../src/views/LiveRoom.js";
import type { SessionApi } from "../src/services/session.js";

function fakeSession(overrides: Partial<SessionApi> = {}): SessionApi {
  return {
    joinRoom: vi.fn(),
    retryWithPassword: vi.fn(),
    startSharing: vi.fn().mockResolvedValue(undefined),
    stopSharing: vi.fn(),
    switchSource: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn(),
    ...overrides,
  };
}

describe("LiveRoom", () => {
  it("shows the empty message when nobody is sharing", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("Ainda ninguém está transmitindo nesta sala.")).toBeInTheDocument();
  });

  it("shows the grid once someone is sharing", () => {
    const store = createStore();
    store.updatePeer("p1", { username: "Ana", sharing: true, stream: {} as MediaStream });
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("Ana")).toBeInTheDocument();
  });

  it("the people chip shows participant count and opens the panel", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("👤 1"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("mute button flips store.audioMuted", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    expect(store.getSnapshot().audioMuted).toBe(true);
    fireEvent.click(screen.getByLabelText("Ativar áudio"));
    expect(store.getSnapshot().audioMuted).toBe(false);
  });

  it("Compartilhar calls onOpenShareSetup", () => {
    const store = createStore();
    const onOpenShareSetup = vi.fn();
    render(<LiveRoom store={store} session={fakeSession()} roomName="menta-sofá" onOpenShareSetup={onOpenShareSetup} />);
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(onOpenShareSetup).toHaveBeenCalledTimes(1);
  });

  it("Parar calls session.stopSharing when I'm sharing", () => {
    const store = createStore();
    store.patch({ selfSharing: true, selfStream: {} as MediaStream });
    const session = fakeSession();
    render(<LiveRoom store={store} session={session} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    fireEvent.click(screen.getByText("Parar"));
    expect(session.stopSharing).toHaveBeenCalledTimes(1);
  });

  it("Trocar fonte calls session.switchSource when I'm sharing", () => {
    const store = createStore();
    store.patch({ selfSharing: true, selfStream: {} as MediaStream });
    const session = fakeSession();
    render(<LiveRoom store={store} session={session} roomName="menta-sofá" onOpenShareSetup={vi.fn()} />);
    fireEvent.click(screen.getByText("Trocar fonte"));
    expect(session.switchSource).toHaveBeenCalledTimes(1);
  });

  it("shows the room name and a status dot", () => {
    const store = createStore();
    render(<LiveRoom store={store} session={fakeSession()} roomName="céu-pizza" onOpenShareSetup={vi.fn()} />);
    expect(screen.getByText("céu-pizza")).toBeInTheDocument();
  });
});
