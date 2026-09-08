import { describe, it, expect } from "vitest";
import { genSlug, parseRoom, buildRTCConfiguration } from "../src/ice.js";

describe("parseRoom", () => {
  it("extracts a slug from a room path", () => {
    expect(parseRoom("/room/game-night-42")).toBe("game-night-42");
  });
  it("tolerates a trailing slash", () => {
    expect(parseRoom("/room/abcdef/")).toBe("abcdef");
  });
  it("returns null for the landing path", () => {
    expect(parseRoom("/")).toBeNull();
  });
  it("returns null for an empty slug", () => {
    expect(parseRoom("/room/")).toBeNull();
  });
  it("returns null for a too-short slug", () => {
    expect(parseRoom("/room/abc")).toBeNull();
  });
});

describe("genSlug", () => {
  it("produces a 12-char slug parseRoom accepts", () => {
    const slug = genSlug();
    expect(slug).toMatch(/^[a-z0-9]{12}$/);
    expect(parseRoom(`/room/${slug}`)).toBe(slug);
  });
  it("is deterministic for a given RNG", () => {
    const rng = () => 0.42;
    expect(genSlug(rng)).toBe(genSlug(rng));
  });
});

describe("buildRTCConfiguration", () => {
  it("wraps ice servers", () => {
    const cfg = buildRTCConfiguration([{ urls: "stun:x:3478" }]);
    expect(cfg).toEqual({ iceServers: [{ urls: "stun:x:3478" }] });
  });
});
