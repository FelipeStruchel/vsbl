// web/test/App.test.tsx
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { createStore } from "../src/state/store.js";
import { App } from "../src/app/App.js";
import type { SessionApi } from "../src/services/session.js";
import { mockMatchMedia } from "./helpers/matchMedia.js";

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

describe("App", () => {
  afterEach(() => {
    mockMatchMedia(false); // undo any test's mockMatchMedia(true) -- desktop is the default
    history.pushState(null, "", "/");
  });

  it("shows Landing at the root path", () => {
    render(<App store={createStore()} session={fakeSession()} />);
    expect(screen.getByText("vsbl")).toBeInTheDocument();
    expect(screen.getByText("Criar sala")).toBeInTheDocument();
  });

  it("Criar sala navigates to a fresh room slug and, once username is submitted, calls joinRoom", () => {
    const session = fakeSession();
    render(<App store={createStore()} session={session} />);
    fireEvent.click(screen.getByText("Criar sala"));
    expect(location.pathname).toMatch(/^\/room\/[a-z0-9-]{12}$/);
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(session.joinRoom).toHaveBeenCalledTimes(1);
  });

  it("joining an existing room by slug calls joinRoom with that exact slug", () => {
    const session = fakeSession();
    render(<App store={createStore()} session={session} />);
    fireEvent.change(screen.getByLabelText("código da sala"), { target: { value: "menta-sofa" } });
    fireEvent.click(screen.getByText("Entrar"));
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(session.joinRoom).toHaveBeenCalledWith("menta-sofa", undefined, undefined);
  });

  it("shows the share setup gate, not cancelable, once store reports a fresh owner", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    // Simulates what session.joinRoom's real room-joined handler does (Task 3).
    act(() => { store.patch({ entered: true, isOwner: true, shareSetupOpen: true, shareSetupCancelable: false }); });
    expect(screen.getByText("Configurar compartilhamento")).toBeInTheDocument();
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();
  });

  it("on mobile, even a fresh room owner never sees the share setup gate -- lands in the live room instead", () => {
    // Reproduces typing a brand-new slug into Landing's "Entrar" field on
    // mobile: the server creates that room and makes the typer its owner,
    // but mobile must never reach ShareSetupGate regardless (Global
    // Constraints: mobile is viewer-only, permanently).
    mockMatchMedia(true);
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: true, shareSetupOpen: true, shareSetupCancelable: false }); });
    expect(screen.queryByText("Configurar compartilhamento")).not.toBeInTheDocument();
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("shows the live room once entered and not mid share-setup", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("clicking Compartilhar from the live room opens a cancelable share setup gate", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(screen.getByText("Configurar compartilhamento")).toBeInTheDocument();
    expect(screen.getByText("Cancelar")).toBeInTheDocument();
  });

  it("Cancelar on a mid-session share setup returns to the live room", () => {
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    act(() => { store.patch({ entered: true, isOwner: false }); });
    fireEvent.click(screen.getByText("Compartilhar"));
    fireEvent.click(screen.getByText("Cancelar"));
    expect(screen.getByText("👤 1")).toBeInTheDocument();
  });

  it("submitting the password form calls session.retryWithPassword", () => {
    const store = createStore();
    const session = fakeSession();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={session} />);
    act(() => { store.patch({ gateStep: "password" }); });
    fireEvent.change(screen.getByPlaceholderText("senha"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(session.retryWithPassword).toHaveBeenCalledWith("s3cr3t");
  });
});
