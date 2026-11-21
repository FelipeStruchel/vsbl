// Usage: node latency-viewer.mjs <viewer-url> [--seconds 60] [--strip-frac 0.0425] [--out file.json]
//                                [--headed] [--room-pass ...]
// Opens the real web viewer (e.g. https://vmi3248034.contaboserver.net/<room>), clicks
// "Entrar na sala" if shown, then for every decoded video frame reads the top strip of the
// <video> into a canvas, decodes the timestamp bands and records (Date.now() - ts).
// Host and viewer MUST be on the same machine (same clock). Requires: npm i playwright.
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { decodeBands } from './bands.mjs';

const args = process.argv.slice(2);
const url = args.find((a) => /^https?:/.test(a));
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const seconds = Number(opt('seconds', 60));
const stripFrac = Number(opt('strip-frac', 96 / 1080)); // strip height / frame height
const out = opt('out', null);
if (!url) { console.error('need viewer url'); process.exit(2); }

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const browser = await chromium.launch({ headless: !args.includes('--headed'), args: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.goto(url);
  const join = page.getByRole('button', { name: 'Entrar na sala' });
  if (await join.isVisible({ timeout: 5000 }).catch(() => false)) await join.click();
  await page.waitForSelector('video', { timeout: 60000 });
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && v.readyState >= 2; }, null, { timeout: 60000 });

  const samples = await page.evaluate(async ({ seconds, stripFrac }) => {
    const v = document.querySelector('video');
    const W = v.videoWidth, H = Math.max(4, Math.round(v.videoHeight * stripFrac * 0.6));
    const cv = new OffscreenCanvas(W, H);
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const lat = [], t0 = performance.now(); let frames = 0;
    await new Promise((resolve) => {
      const tick = () => {
        if (performance.now() - t0 > seconds * 1000) return resolve();
        frames++;
        cx.drawImage(v, 0, 0, W, H, 0, 0, W, H); // top slice, inside the strip
        const px = cx.getImageData(0, 0, W, H).data;
        lat.push({ px: Array.from(px.slice(0, W * 4 * Math.min(H, 8))), now: Date.now(), W });
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    });
    return { lat, frames, elapsed: (performance.now() - t0) / 1000, vw: v.videoWidth, vh: v.videoHeight };
  }, { seconds, stripFrac });

  const lats = [];
  for (const s of samples.lat) {
    const ts = decodeBands(Uint8ClampedArray.from(s.px), s.W);
    const d = ((s.now % 2 ** 32) - ts + 2 ** 32) % 2 ** 32;
    if (d < 10000) lats.push(d); // drop undecodable garbage (blank/black frames)
  }
  lats.sort((a, b) => a - b);
  const result = {
    resolution: `${samples.vw}x${samples.vh}`,
    fps: Math.round((samples.frames / samples.elapsed) * 10) / 10,
    latencyMs: { p50: percentile(lats, 50), p95: percentile(lats, 95), p99: percentile(lats, 99) },
    decodedSamples: lats.length, totalFrames: samples.frames,
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
} finally { await browser.close(); }
