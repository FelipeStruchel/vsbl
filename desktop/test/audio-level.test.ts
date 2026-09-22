// desktop/test/audio-level.test.ts
import { describe, it, expect } from "vitest";
import { computeLevel, levelToSegments } from "../renderer/lib/audio-level.js";

describe("computeLevel", () => {
  it("returns zero for silence", () => {
    const { rms, peak, fraction } = computeLevel(new Float32Array(480).fill(0));
    expect(rms).toBe(0);
    expect(peak).toBe(0);
    expect(fraction).toBe(0);
  });

  it("returns fraction 1 for full-scale samples", () => {
    const { fraction } = computeLevel(new Float32Array(480).fill(1));
    expect(fraction).toBeCloseTo(1, 5);
  });

  it("peak tracks the loudest single sample, rms tracks the average energy", () => {
    const samples = new Float32Array([0, 0, 0, 0, 1]);
    const { rms, peak } = computeLevel(samples);
    expect(peak).toBe(1);
    expect(rms).toBeCloseTo(Math.sqrt(1 / 5), 5);
    expect(rms).toBeLessThan(peak);
  });

  it("fraction is monotonic with rms", () => {
    const quiet = computeLevel(new Float32Array(480).fill(0.01));
    const loud = computeLevel(new Float32Array(480).fill(0.5));
    expect(loud.fraction).toBeGreaterThan(quiet.fraction);
  });

  it("fraction is clamped to [0, 1]", () => {
    const { fraction } = computeLevel(new Float32Array(480).fill(2)); // out-of-range input
    expect(fraction).toBeLessThanOrEqual(1);
    expect(fraction).toBeGreaterThanOrEqual(0);
  });
});

describe("levelToSegments", () => {
  it("maps 0 to 0 segments and 1 to all segments", () => {
    expect(levelToSegments(0)).toBe(0);
    expect(levelToSegments(1)).toBe(5);
  });

  it("rounds up so any nonzero level shows at least one segment", () => {
    expect(levelToSegments(0.01)).toBe(1);
  });

  it("respects a custom segment count", () => {
    expect(levelToSegments(1, 10)).toBe(10);
    expect(levelToSegments(0.5, 10)).toBe(5);
  });
});
