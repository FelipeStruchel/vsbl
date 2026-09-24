// web/test/Landing.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Landing } from "../src/views/Landing.js";
import { mockMatchMedia } from "./helpers/matchMedia.js";

describe("Landing", () => {
  it("shows create and join on desktop widths", () => {
    mockMatchMedia(false);
    render(<Landing onCreate={vi.fn()} onJoin={vi.fn()} />);
    expect(screen.getByText("Criar sala")).toBeInTheDocument();
    expect(screen.getByText("Entrar")).toBeInTheDocument();
  });

  it("hides Criar sala below the mobile breakpoint, keeps Entrar", () => {
    mockMatchMedia(true);
    render(<Landing onCreate={vi.fn()} onJoin={vi.fn()} />);
    expect(screen.queryByText("Criar sala")).not.toBeInTheDocument();
    expect(screen.getByText("Entrar")).toBeInTheDocument();
  });

  it("calls onCreate with the password field's value", () => {
    mockMatchMedia(false);
    const onCreate = vi.fn();
    render(<Landing onCreate={onCreate} onJoin={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("senha (opcional)"), { target: { value: "abc123" } });
    fireEvent.click(screen.getByText("Criar sala"));
    expect(onCreate).toHaveBeenCalledWith("abc123");
  });

  it("calls onCreate with undefined when the password field is empty", () => {
    mockMatchMedia(false);
    const onCreate = vi.fn();
    render(<Landing onCreate={onCreate} onJoin={vi.fn()} />);
    fireEvent.click(screen.getByText("Criar sala"));
    expect(onCreate).toHaveBeenCalledWith(undefined);
  });

  it("calls onJoin with the trimmed, lowercased slug on submit", () => {
    mockMatchMedia(false);
    const onJoin = vi.fn();
    render(<Landing onCreate={vi.fn()} onJoin={onJoin} />);
    fireEvent.change(screen.getByLabelText("código da sala"), { target: { value: "  MENTA-Sofa  " } });
    fireEvent.click(screen.getByText("Entrar"));
    expect(onJoin).toHaveBeenCalledWith("menta-sofa");
  });

  it("does not call onJoin when the slug field is empty", () => {
    mockMatchMedia(false);
    const onJoin = vi.fn();
    render(<Landing onCreate={vi.fn()} onJoin={onJoin} />);
    fireEvent.click(screen.getByText("Entrar"));
    expect(onJoin).not.toHaveBeenCalled();
  });
});
