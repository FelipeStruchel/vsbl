// 32-bit timestamp <-> black/white bands. Shared by latency-host.html (inlined copy
// of encodeBands) and latency-viewer.mjs.
export const BITS = 32;

/** ts (0..2^32-1) -> 32 booleans, MSB first; true = white band. */
export function encodeBands(ts) {
  if (!Number.isInteger(ts) || ts < 0 || ts > 0xffffffff) throw new RangeError('ts must be a uint32');
  const out = [];
  for (let i = BITS - 1; i >= 0; i--) out.push(Math.floor(ts / 2 ** i) % 2 === 1);
  return out;
}

/**
 * RGBA pixels of one or more rows `width` wide -> uint32.
 * Each band is width/32 px wide; only its central half is sampled (edges blur under
 * video compression), luminance averaged over all rows, threshold 128.
 */
export function decodeBands(pixels, width) {
  const rows = Math.floor(pixels.length / (width * 4));
  let ts = 0;
  for (let b = 0; b < BITS; b++) {
    const x0 = Math.floor((b * width) / BITS);
    const x1 = Math.floor(((b + 1) * width) / BITS);
    const q = Math.floor((x1 - x0) / 4);
    const from = x0 + q, to = Math.max(from + 1, x1 - q);
    let sum = 0, n = 0;
    for (let r = 0; r < rows; r++) {
      for (let x = from; x < to; x++) {
        const i = (r * width + x) * 4;
        sum += 0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2];
        n++;
      }
    }
    ts = ts * 2 + (sum / n >= 128 ? 1 : 0);
  }
  return ts;
}

/** Test helper: render bands to an RGBA Uint8ClampedArray. */
export function renderBands(bands, width, rows = 1) {
  const px = new Uint8ClampedArray(width * rows * 4);
  for (let r = 0; r < rows; r++)
    for (let x = 0; x < width; x++) {
      const v = bands[Math.min(BITS - 1, Math.floor((x * BITS) / width))] ? 255 : 0;
      const i = (r * width + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = v;
      px[i + 3] = 255;
    }
  return px;
}
