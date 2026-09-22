// desktop/test/App.test.tsx
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { App } from "../renderer/app/App.js";

describe("App", () => {
  it("renders", () => {
    render(<App />);
    expect(screen.getByText("vsbl")).toBeInTheDocument();
  });
});
