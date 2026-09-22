// web/test/room-identity.test.ts
import { describe, it, expect } from "vitest";
import { roomIdentity, peerColor } from "../src/brand/room-identity.js";

describe("roomIdentity", () => {
  it("is deterministic for the same slug", () => {
    expect(roomIdentity("game-night-42")).toEqual(roomIdentity("game-night-42"));
  });

  it("produces a name that embeds the color", () => {
    const { name, color } = roomIdentity("game-night-42");
    expect(name).toBe(`${color}-${name.split("-").slice(1).join("-")}`);
    expect(name.startsWith(`${color}-`)).toBe(true);
  });

  it("uses only the five defined colors", () => {
    const colors = new Set(["manga", "framboesa", "menta", "ceu", "uva"]);
    for (const slug of ["a", "bb", "ccc", "dddd", "eeeee", "ffffff", "ggggggg"]) {
      expect(colors.has(roomIdentity(slug).color)).toBe(true);
    }
  });

  it("differs for different slugs (no trivial collision across a small sample)", () => {
    const names = new Set(
      ["room-one", "room-two", "room-three", "room-four", "room-five"].map((s) => roomIdentity(s).name),
    );
    expect(names.size).toBeGreaterThan(1);
  });
});

describe("peerColor", () => {
  it("is deterministic for the same peer id", () => {
    expect(peerColor("abc123")).toBe(peerColor("abc123"));
  });

  it("uses only the five defined colors", () => {
    const colors = new Set(["manga", "framboesa", "menta", "ceu", "uva"]);
    expect(colors.has(peerColor("abc123"))).toBe(true);
  });
});
