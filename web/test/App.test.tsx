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

  it("leaving a room via back navigation, then joining a different room, shows RoomGate (not a stale LiveRoom) and calls joinRoom for the new room", () => {
    // Final review Critical #1: store.entered (and the rest of the
    // room-scoped slice) used to leak from room A into room B because the
    // single Store instance is shared across every Room mount and was
    // never reset on unmount/remount.
    const store = createStore();
    const session = fakeSession();
    history.pushState(null, "", "/room/room-a");
    render(<App store={store} session={session} />);
    // Simulates what session.joinRoom's real room-joined handler does for
    // room A (Task 3), same pattern as this file's other tests.
    act(() => { store.patch({ entered: true, isOwner: false }); });
    expect(screen.getByText("👤 1")).toBeInTheDocument();

    // Browser Back button: pathname becomes "/", App swaps Room -> Landing,
    // unmounting Room. Matches useLocation.test.tsx's own popstate pattern.
    act(() => {
      history.pushState(null, "", "/");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByText("Criar sala")).toBeInTheDocument();

    // From Landing, join a *different* room B.
    fireEvent.change(screen.getByLabelText("código da sala"), { target: { value: "room-b" } });
    fireEvent.click(screen.getByText("Entrar"));

    // Must land on RoomGate for room B, not a stale LiveRoom still showing
    // room A's leftover peers/state.
    expect(screen.getByText("Entrar na sala")).toBeInTheDocument();
    expect(screen.queryByText("👤 1")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(session.joinRoom).toHaveBeenCalledTimes(1);
    expect(session.joinRoom).toHaveBeenCalledWith("room-b", undefined, undefined);
  });

  it("renders state.error as a visible banner regardless of which gate is showing", () => {
    // Final review Important #2: state.error was written by session.ts but
    // never rendered by any view.
    const store = createStore();
    history.pushState(null, "", "/room/menta-sofa");
    render(<App store={store} session={fakeSession()} />);
    // RoomGate is showing (store.entered is still false) -- matches the
    // "sala cheia" case from session.ts's error-msg handler.
    act(() => { store.patch({ error: "sala cheia" }); });
    expect(screen.getByText("sala cheia")).toBeInTheDocument();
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
