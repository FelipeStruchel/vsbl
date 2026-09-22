export interface AudioLevel {
  rms: number;
  peak: number;
  /** rms mapped to [0, 1] on a -60..0 dBFS scale, clamped -- what the meter draws. */
  fraction: number;
}

const FLOOR_DB = -60;

function clamp(x: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, x));
}

export function computeLevel(samples: Float32Array): AudioLevel {
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    sumSquares += s * s;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
  }
  const rms = samples.length > 0 ? Math.sqrt(sumSquares / samples.length) : 0;
  const db = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
  const fraction = clamp((db - FLOOR_DB) / -FLOOR_DB, 0, 1);
  return { rms, peak: clamp(peak, 0, 1), fraction };
}

export function levelToSegments(fraction: number, segmentCount = 5): number {
  return Math.ceil(clamp(fraction, 0, 1) * segmentCount);
}
