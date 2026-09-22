import type { QualityLimitation } from "../../../web/src/rtc.js";
export type { QualityLimitation };

export type ViewerHealth = "connecting" | "good" | "weak" | "bad";

export interface ViewerHealthInput {
  state: RTCPeerConnectionState;
  rttMs: number | null;
  fps: number | null;
  targetFps: number;
  limitation: QualityLimitation;
}

export function viewerHealth(input: ViewerHealthInput): ViewerHealth {
  const { state, rttMs, fps, targetFps, limitation } = input;

  if (state === "new" || state === "connecting") return "connecting";
  if (state === "disconnected" || state === "failed" || state === "closed") return "bad";
  if (rttMs !== null && rttMs > 250) return "bad";
  if (fps !== null && fps < 0.5 * targetFps) return "bad";
  if (rttMs !== null && rttMs > 100) return "weak";
  if (fps !== null && fps < 0.8 * targetFps) return "weak";
  if (limitation === "bandwidth" || limitation === "cpu") return "weak";
  return "good";
}
