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

// System Chrome, not Playwright's bundled Chromium: the bundled build has no proprietary codecs (H.264).
const browser = await chromium.launch({ channel: opt('channel', 'chrome'), headless: !args.includes('--headed'), args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.goto(url);
  const join = page.getByRole('button', { name: 'Entrar na sala' });
  if (await join.isVisible({ timeout: 5000 }).catch(() => false)) {
    // A real click is swallowed in headless Chrome while the gate's vsbl:// probe is pending;
    // requestSubmit() drives the same form handler (see viewer-e2e.mjs clickUntilGone).
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      await join.evaluate((el) => el.form.requestSubmit(el)).catch(() => {});
      try { await join.waitFor({ state: 'hidden', timeout: 3000 }); break; } catch { /* retry */ }
    }
  }
  await page.waitForSelector('video', { timeout: 60000 });
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && v.readyState >= 2; }, null, { timeout: 60000 });

  const samples = await page.evaluate(async ({ seconds, decodeSrc }) => {
    // Decode in-page and keep only the latency number: shipping raw pixels per frame OOMs node.
    const decode = new Function(`const BITS = 32; return ${decodeSrc};`)();
    const v = document.querySelector('video');
    const W = v.videoWidth, VH = v.videoHeight, rows = 8;
    const cx = new OffscreenCanvas(W, rows).getContext('2d', { willReadFrequently: true });
    const readAt = (y, nowMs) => {
      cx.drawImage(v, 0, y, W, rows, 0, 0, W, rows);
      const ts = decode(cx.getImageData(0, 0, W, rows).data, W);
      return ((nowMs % 2 ** 32) - ts + 2 ** 32) % 2 ** 32;
    };
    // Calibrate: the strip's vertical position depends on window decorations (title bar) and scaling,
    // so find the rows where the decoded timestamp is plausible (0..3 s old) on most of 40 frames.
    const cand = []; for (let y = 0; y + rows <= Math.min(VH, 320); y += 4) cand.push(y);
    const hits = new Map(cand.map((y) => [y, 0]));
    let calFrames = 0;
    await new Promise((resolve) => {
      const tick = () => {
        const nowMs = Date.now();
        for (const y of cand) if (readAt(y, nowMs) < 3000) hits.set(y, hits.get(y) + 1);
        if (++calFrames >= 40) return resolve();
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    });
    const good = cand.filter((y) => hits.get(y) >= 28);
    if (!good.length) return { calibrationFailed: true, vw: W, vh: VH };
    const y0 = good[Math.floor(good.length / 2)];
    const lat = []; let frames = 0, bad = 0; const t0 = performance.now();
    await new Promise((resolve) => {
      const tick = () => {
        const nowMs = Date.now();
        if (performance.now() - t0 > seconds * 1000) return resolve();
        frames++;
        const d = readAt(y0, nowMs);
        if (d < 10000) lat.push(d); else bad++;
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    });
    return { stripY: y0, lat, frames, bad, elapsed: (performance.now() - t0) / 1000, vw: W, vh: VH };
  }, { seconds, decodeSrc: decodeBands.toString() });
  if (samples.calibrationFailed) throw new Error('band strip not found in the video: ' + JSON.stringify(samples));

  const lats = samples.lat;
  lats.sort((a, b) => a - b);
  const result = {
    resolution: `${samples.vw}x${samples.vh}`,
    fps: Math.round((samples.frames / samples.elapsed) * 10) / 10,
    latencyMs: { p50: percentile(lats, 50), p95: percentile(lats, 95), p99: percentile(lats, 99) },
    decodedSamples: lats.length, undecodableSamples: samples.bad, totalFrames: samples.frames, stripY: samples.stripY,
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
} finally { await browser.close(); }
