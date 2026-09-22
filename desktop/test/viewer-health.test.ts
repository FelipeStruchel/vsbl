// desktop/test/viewer-health.test.ts
import { describe, it, expect } from "vitest";
import { viewerHealth } from "../renderer/lib/viewer-health.js";

const base = { state: "connected" as const, rttMs: 30, fps: 30, targetFps: 30, limitation: null };

describe("viewerHealth", () => {
  it("is connecting for new/connecting states regardless of metrics", () => {
    expect(viewerHealth({ ...base, state: "new" })).toBe("connecting");
    expect(viewerHealth({ ...base, state: "connecting" })).toBe("connecting");
  });

  it("is bad for disconnected/failed/closed states", () => {
    expect(viewerHealth({ ...base, state: "disconnected" })).toBe("bad");
    expect(viewerHealth({ ...base, state: "failed" })).toBe("bad");
    expect(viewerHealth({ ...base, state: "closed" })).toBe("bad");
  });

  it("is bad when rtt exceeds 250ms", () => {
    expect(viewerHealth({ ...base, rttMs: 251 })).toBe("bad");
    expect(viewerHealth({ ...base, rttMs: 250 })).not.toBe("bad");
  });

  it("is bad when fps drops below half the target", () => {
    expect(viewerHealth({ ...base, targetFps: 30, fps: 14 })).toBe("bad");
    expect(viewerHealth({ ...base, targetFps: 30, fps: 15 })).not.toBe("bad");
  });

  it("is weak when rtt exceeds 100ms but not 250ms", () => {
    expect(viewerHealth({ ...base, rttMs: 101 })).toBe("weak");
  });

  it("is weak when fps drops below 80% of target but not below half", () => {
    expect(viewerHealth({ ...base, targetFps: 30, fps: 23 })).toBe("weak");
  });

  it("is weak when quality is limited by bandwidth or cpu", () => {
    expect(viewerHealth({ ...base, limitation: "bandwidth" })).toBe("weak");
    expect(viewerHealth({ ...base, limitation: "cpu" })).toBe("weak");
  });

  it("is good otherwise", () => {
    expect(viewerHealth(base)).toBe("good");
  });

  it("does not let an unmeasured (null) metric degrade the result", () => {
    expect(viewerHealth({ ...base, rttMs: null, fps: null })).toBe("good");
  });
});
