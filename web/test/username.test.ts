import { describe, it, expect, beforeEach } from "vitest";
import { getSavedUsername, saveUsername } from "../src/username.js";

// Same environment note as client-id.test.ts -- web/'s vitest environment
// is plain "node" (see vitest.config.ts), so a minimal Map-backed
// localStorage stub is used instead of pulling in a DOM dependency.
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

describe("getSavedUsername / saveUsername", () => {
  it("returns an empty string when nothing was ever saved", () => {
    expect(getSavedUsername()).toBe("");
  });

  it("returns whatever was last saved", () => {
    saveUsername("Ana");
    expect(getSavedUsername()).toBe("Ana");
  });

  it("saving again overwrites the previous value", () => {
    saveUsername("Ana");
    saveUsername("Ana Nova");
    expect(getSavedUsername()).toBe("Ana Nova");
  });
});
