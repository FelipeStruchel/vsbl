// web/test/RoomGate.test.tsx
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { RoomGate } from "../src/views/RoomGate.js";

const realLocation = window.location;

beforeEach(() => {
  // RoomGate attempts window.location.href = "vsbl://..." on mount (the
  // deep-link fallback attempt, matching the original ui.ts). jsdom doesn't
  // implement navigation to a scheme it doesn't know, so swap in a plain
  // mutable object for the duration of this file's tests only.
  delete (window as any).location;
  (window as any).location = { ...realLocation, href: "" };
});

afterEach(() => {
  (window as any).location = realLocation;
});

function baseProps(overrides: Partial<Parameters<typeof RoomGate>[0]> = {}) {
  return {
    roomName: "menta-sofá",
    slug: "menta-sofa",
    username: "",
    gateStep: "username" as const,
    joining: false,
    passwordError: null,
    onSubmitUsername: vi.fn(),
    onSubmitPassword: vi.fn(),
    ...overrides,
  };
}

describe("RoomGate", () => {
  it("shows the username form by default, pre-filled from props", () => {
    render(<RoomGate {...baseProps({ username: "Ana" })} />);
    expect(screen.getByLabelText(/seu nome/)).toHaveValue("Ana");
    expect(screen.getByText("Entrar na sala")).toBeInTheDocument();
  });

  it("submits the entered username", () => {
    const props = baseProps();
    render(<RoomGate {...props} />);
    fireEvent.change(screen.getByLabelText(/seu nome/), { target: { value: "Bruno" } });
    fireEvent.click(screen.getByText("Entrar na sala"));
    expect(props.onSubmitUsername).toHaveBeenCalledWith("Bruno");
  });

  it("disables the submit button while joining", () => {
    render(<RoomGate {...baseProps({ joining: true })} />);
    expect(screen.getByText("Entrar na sala")).toBeDisabled();
  });

  it("shows the password form when gateStep is password, with the error if given", () => {
    render(<RoomGate {...baseProps({ gateStep: "password", passwordError: "senha incorreta" })} />);
    expect(screen.getByText("senha incorreta")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("senha")).toBeInTheDocument();
  });

  it("submits the entered password", () => {
    const props = baseProps({ gateStep: "password" as const });
    render(<RoomGate {...props} />);
    fireEvent.change(screen.getByPlaceholderText("senha"), { target: { value: "s3cr3t" } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(props.onSubmitPassword).toHaveBeenCalledWith("s3cr3t");
  });

  it("shows the room's display name", () => {
    render(<RoomGate {...baseProps({ roomName: "céu-pizza" })} />);
    expect(screen.getByText("céu-pizza")).toBeInTheDocument();
  });

  it("renders an Abrir no app fallback button", () => {
    render(<RoomGate {...baseProps()} />);
    expect(screen.getByText("Abrir no app")).toBeInTheDocument();
  });
});
