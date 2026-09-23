// desktop/test/SetupView.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore } from "../renderer/state/store.js";
import { SetupView } from "../renderer/views/SetupView.js";

beforeEach(() => {
  (window as any).vsblDesktop = {
    listSources: vi.fn().mockResolvedValue([
      { id: "screen:0", name: "Tela inteira", thumbnailDataUrl: null },
      { id: "window:1", name: "Bloco de Notas", thumbnailDataUrl: null },
    ]),
    listCommsApps: vi.fn().mockResolvedValue([{ pid: 123, exeName: "Discord.exe" }]),
    copyToClipboard: vi.fn(),
  };
});

describe("SetupView", () => {
  it("disables 'Ir ao vivo' until a source is selected, then enables it", async () => {
    const store = createStore();
    render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByText("Ir ao vivo")).toBeDisabled();

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Ir ao vivo")).not.toBeDisabled();
  });

  it("calls onGoLive with the entered password when clicked", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/senha/), { target: { value: "hunter2" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith("hunter2");
  });

  it("locks the password field once a room is already open", () => {
    const store = createStore();
    store.patch({ url: "https://example.test/room/abc", roomName: "menta-pipoca" });
    render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByPlaceholderText("definida na criação da sala")).toBeDisabled();
    expect(screen.getByText("sala menta-pipoca")).toBeInTheDocument();
  });

  it("shows no Cancelar button by default, but shows one (with a custom submit label) when onCancel is given", () => {
    const store = createStore();
    const { rerender } = render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();

    const onCancel = vi.fn();
    rerender(<SetupView store={store} onGoLive={() => {}} onCancel={onCancel} submitLabel="Confirmar" />);
    expect(screen.getByText("Confirmar")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows entry-mode tabs by default, but not when reused for 'trocar tela' (onCancel set)", () => {
    const store = createStore();
    const { rerender } = render(<SetupView store={store} onGoLive={() => {}} />);
    expect(screen.getByText("Entrar com um link")).toBeInTheDocument();

    rerender(<SetupView store={store} onGoLive={() => {}} onCancel={() => {}} submitLabel="Confirmar" />);
    expect(screen.queryByText("Entrar com um link")).not.toBeInTheDocument();
  });

  it("extracts the slug from a pasted room URL and calls onGoLive with it", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    fireEvent.click(screen.getByText("Entrar com um link"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), {
      target: { value: "https://vmi3248034.contaboserver.net/room/abcdefghijkl" },
    });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith(undefined, "abcdefghijkl");
  });

  it("treats a bare pasted slug (no URL) the same as a full link", async () => {
    const store = createStore();
    const onGoLive = vi.fn();
    render(<SetupView store={store} onGoLive={onGoLive} />);
    fireEvent.click(screen.getByText("Entrar com um link"));

    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.change(screen.getByLabelText(/link ou código/i), { target: { value: "abcdefghijkl" } });
    fireEvent.click(screen.getByText("Ir ao vivo"));
    expect(onGoLive).toHaveBeenCalledWith(undefined, "abcdefghijkl");
  });

  it("disables 'Ir ao vivo' in join mode until a link/slug is entered, even with a source selected", async () => {
    const store = createStore();
    render(<SetupView store={store} onGoLive={() => {}} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Ir ao vivo")).toBeDisabled();
  });
});
