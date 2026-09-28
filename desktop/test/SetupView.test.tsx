// desktop/test/SetupView.test.tsx
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { createStore, DEFAULT_STATE } from "../renderer/state/store.js";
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

describe("SetupView -- entry mode", () => {
  it("shows the room panel and username field, with 'Entrar na sala' always enabled", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    expect(screen.getByText("Entrar na sala")).not.toBeDisabled();
    expect(screen.getByLabelText(/seu nome/i)).toBeInTheDocument();
  });

  it("calls onSubmitEntry with the username and no joinSlug when creating a room", () => {
    const store = createStore();
    const onSubmitEntry = vi.fn();
    render(<SetupView store={store} mode="entry" onSubmitEntry={onSubmitEntry} />);
    fireEvent.change(screen.getByLabelText(/seu nome/i), { target: { value: "Ana" } });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(onSubmitEntry).toHaveBeenCalledWith("Ana", undefined, undefined);
  });

  it("extracts the slug when entering by link", () => {
    const store = createStore();
    const onSubmitEntry = vi.fn();
    render(<SetupView store={store} mode="entry" onSubmitEntry={onSubmitEntry} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    fireEvent.change(screen.getByLabelText(/link ou código/i), {
      target: { value: "https://vmi3248034.contaboserver.net/room/abcdefghijkl" },
    });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(onSubmitEntry).toHaveBeenCalledWith("", "abcdefghijkl", undefined);
  });

  it("disables submit in join mode until a link/slug is entered", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    fireEvent.click(screen.getByText("Entrar com um link"));
    expect(screen.getByText("Entrar na sala")).toBeDisabled();
  });

  it("does not show the source picker in entry mode", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    expect(screen.queryByText("Tela inteira")).not.toBeInTheDocument();
  });

  it("pre-fills the join tab and slug when given an initialJoinSlug", () => {
    const store = createStore();
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} initialJoinSlug="abcdefghijkl" />);
    expect(screen.getByLabelText(/link ou código/i)).toHaveValue("abcdefghijkl");
  });

  it("pre-fills the username field from the store's saved preference", () => {
    const store = createStore({ ...DEFAULT_STATE, username: "Ana" });
    render(<SetupView store={store} mode="entry" onSubmitEntry={() => {}} />);
    expect(screen.getByLabelText(/seu nome/i)).toHaveValue("Ana");
  });
});

describe("SetupView -- pick-source mode", () => {
  it("shows the source picker and disables submit until a source is selected", async () => {
    const store = createStore();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={() => {}} submitLabel="Compartilhar" />);
    expect(screen.getByText("Compartilhar")).toBeDisabled();
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    expect(screen.getByText("Compartilhar")).not.toBeDisabled();
  });

  it("does not show the room panel or username field in pick-source mode", () => {
    const store = createStore();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={() => {}} submitLabel="Compartilhar" />);
    expect(screen.queryByLabelText(/seu nome/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Entrar com um link")).not.toBeInTheDocument();
  });

  it("shows a Cancelar button when onCancel is given, and calls it", () => {
    const store = createStore();
    const onCancel = vi.fn();
    render(
      <SetupView store={store} mode="pick-source" onSubmitSource={() => {}} onCancel={onCancel} submitLabel="Confirmar" />,
    );
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("calls onSubmitSource (no arguments) when a source is selected and submit is clicked", async () => {
    const store = createStore();
    const onSubmitSource = vi.fn();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={onSubmitSource} submitLabel="Compartilhar" />);
    await waitFor(() => screen.getByText("Tela inteira"));
    fireEvent.click(screen.getByText("Tela inteira").closest("button")!);
    fireEvent.click(screen.getByText("Compartilhar"));
    expect(onSubmitSource).toHaveBeenCalledTimes(1);
  });

  it("populates the exclude-audio dropdown with detected comms apps (e.g. Discord)", async () => {
    const store = createStore();
    render(<SetupView store={store} mode="pick-source" onSubmitSource={() => {}} submitLabel="Compartilhar" />);
    await waitFor(() => screen.getByText("Discord.exe"));
    fireEvent.change(screen.getByLabelText(/excluir o áudio/i), { target: { value: "123" } });
    expect(store.getSnapshot().excludePid).toBe(123);
  });
});
