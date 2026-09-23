import { describe, it, expect, beforeEach } from "vitest";
import { resolveClientId } from "../src/client-id.js";

// web/'s vitest environment is plain "node" (see vitest.config.ts) -- no
// jsdom/localStorage global. resolveClientId only ever calls getItem/
// setItem, so a minimal Map-backed stub is enough; not worth adding a DOM
// dependency just for this.
class FakeStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  clear(): void {
    this.data.clear();
  }
}
(globalThis as any).localStorage = new FakeStorage();

beforeEach(() => (globalThis as any).localStorage.clear());

describe("resolveClientId", () => {
  it("generates and stores a new id when none exists", () => {
    expect(localStorage.getItem("vsbl-client-id")).toBeNull();
    const id = resolveClientId();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(localStorage.getItem("vsbl-client-id")).toBe(id);
  });

  it("returns the same id on a later call (e.g. a page reload)", () => {
    const first = resolveClientId();
    expect(resolveClientId()).toBe(first);
  });

  it("keeps a pre-existing id from localStorage instead of generating a new one", () => {
    localStorage.setItem("vsbl-client-id", "existing-id-123");
    expect(resolveClientId()).toBe("existing-id-123");
  });
});
