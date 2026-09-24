// web/test/ShareSetupGate.test.tsx
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShareSetupGate } from "../src/views/ShareSetupGate.js";

describe("ShareSetupGate", () => {
  it("starts with 1080p/30fps defaults and no warning", () => {
    render(<ShareSetupGate onStart={vi.fn()} />);
    expect(screen.getByDisplayValue("Full HD (1080p)")).toBeInTheDocument();
    expect(screen.getByDisplayValue("30 fps")).toBeInTheDocument();
    expect(screen.queryByText(/pesado/)).not.toBeInTheDocument();
  });

  it("shows the warning for 4K", () => {
    render(<ShareSetupGate onStart={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Qualidade"), { target: { value: "2160p" } });
    expect(screen.getByText(/Muito pesado/)).toBeInTheDocument();
  });

  it("calls onStart with the selected preset and fps", () => {
    const onStart = vi.fn();
    render(<ShareSetupGate onStart={onStart} />);
    fireEvent.change(screen.getByLabelText("Qualidade"), { target: { value: "720p" } });
    fireEvent.change(screen.getByLabelText("Taxa de quadros"), { target: { value: "60" } });
    fireEvent.click(screen.getByText("Iniciar compartilhamento"));
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ id: "720p" }), 60);
  });

  it("shows Cancelar only when onCancel is given, and calls it", () => {
    const onCancel = vi.fn();
    const { rerender } = render(<ShareSetupGate onStart={vi.fn()} />);
    expect(screen.queryByText("Cancelar")).not.toBeInTheDocument();
    rerender(<ShareSetupGate onStart={vi.fn()} onCancel={onCancel} />);
    fireEvent.click(screen.getByText("Cancelar"));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
