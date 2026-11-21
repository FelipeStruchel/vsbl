// Viewer e2e harness for the transport spikes (Task 9, Step 3/4).
//
//   node viewer-e2e.mjs --engine webrtcrs --fps 30 --seconds 60 --out run.json
//   node viewer-e2e.mjs --engine webrtcrs --mode recv          # browser sends H.264, spike decodes
//   node viewer-e2e.mjs --engine webrtcrs --keyframe-test      # PLI -> request_keyframe check
//
// What it does (send mode, default):
//   1. opens tools/baseline/latency-host.html fullscreen in a HEADED browser (it paints a 32-band
//      Date.now() strip, see bands.mjs) -- the spike captures that monitor;
//   2. spawns the spike (`--signal <url> --room <slug> ...`) and waits for its READY line;
//   3. opens the REAL web viewer (<web>/room/<slug>) in a headless Chromium-family browser, clicks
//      "Entrar na sala", waits for decoded frames;
//   4. for `--seconds` reads the band strip of every presented <video> frame (requestVideoFrameCallback),
//      decodes it and records Date.now() - timestamp  => p50/p95/p99 (host and viewer share one machine,
//      hence one clock);
//   5. dumps the viewer's WebRTC stats (codec, PLI/NACK counts, candidate pair type, ...) and the
//      spike's own per-second CSV (bitrate, GCC estimate, PLI count, ...).
// Only band values / counters are kept; no frame or screenshot is ever written to disk.
//
// Needs: `npm i` in tools/baseline (playwright); a Chromium-family browser with H.264 (Chrome/Edge
// via --channel, the bundled Chromium has no proprietary codecs); signaling + web dev server running
// (see README). Windows host machine: run this script with Windows node so host page, spike and viewer
// share the clock/display.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { writeFileSync, createWriteStream, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { decodeBands } from './bands.mjs';
import { buildBudget, statsDelta } from './budget.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const flag = (n) => args.includes('--' + n);

const engine = opt('engine', 'webrtcrs');
const mode = opt('mode', 'send'); // send | recv
const fps = Number(opt('fps', 30));
const seconds = Number(opt('seconds', 60));
const warmup = Number(opt('warmup', 5));
const signalUrl = opt('signal', 'http://localhost:8080');
const webUrl = opt('web', 'http://localhost:5173');
const viewerChannel = opt('channel', 'chrome');
const hostChannel = opt('host-channel', 'msedge');
const bitrate = opt('bitrate', fps >= 60 ? '12000000' : '8000000');
const out = opt('out', null);
const spikeLog = opt('spike-log', null);
const keyframeTest = flag('keyframe-test');
const captureMode = opt('capture', 'window'); // window: capture the host page window (exact size); monitor: whole monitor 0
// Outer size that yields a 1920x1080 capture (WGC window capture excludes the 7 px side / 1 px top / 7 px bottom frame).
const winW = Number(opt('win-w', 1934)), winH = Number(opt('win-h', 1088));
const stripFrac = Number(opt('strip-frac', 96 / 1080));
const traceOn = flag('trace');
if (opt('exp', null)) process.env.VSBL_EXP = opt('exp', ''); // encoder/capture experiment switches, see vsbl-capture exp()
const hostTitle = opt('host-title', 'vsbl-bench-host'); // must NOT match any window the user may have open (substring match in the spike)
const viewerHint = opt('viewer-hint', ''); // '' | playout | jbt | both : experiment only, injected into the page, web/src is untouched
const traceOut = opt('trace-out', null);
const extraSpikeArgs = (opt('spike-args', '') || '').split(/[ ,]/).filter(Boolean);
const ext = process.platform === 'win32' ? '.exe' : '';
const repoRoot = path.resolve(here, '..', '..');
const spikesRoot = process.env.VSBL_SPIKES || path.join(repoRoot, 'desktop-rs', 'spikes');
const spikeExe = opt('spike-exe', path.join(spikesRoot, `rtc-${engine}`, 'target', 'release', `rtc-${engine}-spike${ext}`));

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

const slugAlphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
const slug = Array.from({ length: 12 }, () => slugAlphabet[Math.floor(Math.random() * slugAlphabet.length)]).join('');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Chrome hides host candidates behind mDNS names unless media permission was granted; webrtc-rs
// does not resolve them, so switch that off (same machine, no privacy concern).
const chromeArgs = ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'];

const cleanups = [];
async function cleanup() { for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } } }
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });

/** Starts the spike, returns { lines, waitFor(regex, ms), kill() }. */
function startSpike(extra) {
  if (!existsSync(spikeExe)) throw new Error(`spike binary not found: ${spikeExe} (use --spike-exe)`);
  const a = ['--signal', signalUrl, '--room', slug, ...extra, ...extraSpikeArgs];
  console.error(`spawn: ${spikeExe} ${a.join(' ')}`);
  const child = spawn(spikeExe, a, { stdio: ['ignore', 'pipe', 'pipe'] });
  const lines = [];
  const log = spikeLog ? createWriteStream(spikeLog) : null;
  const waiters = [];
  let buf = '';
  const onData = (d) => {
    buf += d.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      lines.push(line); log?.write(line + '\n');
      for (const w of [...waiters]) if (w.re.test(line)) { waiters.splice(waiters.indexOf(w), 1); w.res(line); }
    }
  };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  let exited = null;
  child.on('exit', (c) => { exited = c; for (const w of waiters) w.rej(new Error(`spike exited (${c}) before: ${w.re}\n${lines.slice(-15).join('\n')}`)); });
  const waitFor = (re, ms = 30000) => new Promise((res, rej) => {
    const hit = lines.find((l) => re.test(l));
    if (hit) return res(hit);
    if (exited !== null) return rej(new Error(`spike already exited (${exited})`));
    const w = { re, res, rej };
    waiters.push(w);
    setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error(`timeout waiting for ${re}\n${lines.slice(-15).join('\n')}`)); } }, ms);
  });
  const kill = async () => { if (exited === null) { child.kill(); await sleep(500); } log?.end(); };
  cleanups.push(kill);
  return { lines, waitFor, kill };
}

/** Parses the spike's per-second CSV (header line starting with "t_s,"). */
function parseCsv(lines) {
  const h = lines.findIndex((l) => l.startsWith('t_s,'));
  if (h < 0) return [];
  const cols = lines[h].split(',');
  return lines.slice(h + 1).filter((l) => /^\d+,/.test(l)).map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v])));
}
const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

// Wraps RTCPeerConnection so the page can read stats from the app's own connections.
const PC_HOOK = `(() => {
  const Orig = window.RTCPeerConnection; window.__pcs = [];
  window.RTCPeerConnection = function (...a) { const pc = new Orig(...a); window.__pcs.push(pc);
    pc.addEventListener('track', (e) => { const h = window.__hint; if (!h || e.track.kind !== 'video') return;
      if (h === 'playout' || h === 'both') { try { e.receiver.playoutDelayHint = 0; } catch {} }
      if (h === 'jbt' || h === 'both') { try { e.receiver.jitterBufferTarget = 0; } catch {} } });
    return pc; };
  window.RTCPeerConnection.prototype = Orig.prototype;
  Object.setPrototypeOf(window.RTCPeerConnection, Orig);
})();`;

async function rtcStats(page) {
  return page.evaluate(async () => {
    const r = {};
    for (const pc of window.__pcs || []) {
      const rep = await pc.getStats();
      const byId = new Map(); rep.forEach((v) => byId.set(v.id, v));
      rep.forEach((s) => {
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          const c = byId.get(s.codecId);
          r.video = {
            codec: c?.mimeType, fmtp: c?.sdpFmtpLine, framesDecoded: s.framesDecoded, framesDropped: s.framesDropped,
            framesPerSecond: s.framesPerSecond, keyFramesDecoded: s.keyFramesDecoded, packetsReceived: s.packetsReceived,
            packetsLost: s.packetsLost, nackCount: s.nackCount, pliCount: s.pliCount, firCount: s.firCount,
            freezeCount: s.freezeCount, frameWidth: s.frameWidth, frameHeight: s.frameHeight,
            jitterBufferDelayMs: s.jitterBufferEmittedCount ? (s.jitterBufferDelay / s.jitterBufferEmittedCount) * 1000 : null,
            decoder: s.decoderImplementation, powerEfficientDecoder: s.powerEfficientDecoder,
            totalDecodeTimeMs: s.framesDecoded ? (s.totalDecodeTime / s.framesDecoded) * 1000 : null,
          };
        } else if (s.type === 'inbound-rtp' && s.kind === 'audio') {
          const c = byId.get(s.codecId);
          r.audio = { codec: c?.mimeType, packetsReceived: s.packetsReceived, packetsLost: s.packetsLost, totalAudioEnergy: s.totalAudioEnergy, jitter: s.jitter };
        } else if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') {
          const l = byId.get(s.localCandidateId), rm = byId.get(s.remoteCandidateId);
          r.pair = { local: l?.candidateType, remote: rm?.candidateType, protocol: l?.protocol, rttMs: s.currentRoundTripTime * 1000 };
        }
      });
      const sdp = pc.remoteDescription?.sdp || '';
      const mv = sdp.split(/\r?\n/).find((l) => l.startsWith('m=video'));
      r.remoteVideoM = mv; r.remoteVideoRtpmaps = sdp.split(/\r?\n/).filter((l) => /^a=rtpmap:\d+ H264/.test(l)).length;
    }
    return r;
  });
}

/** Submits the room-gate form and checks that the gate went away, retrying a few times. */
async function clickUntilGone(btn) {
  for (let i = 0; i < 6; i++) {
    await sleep(1000);
    // A real mouse click is swallowed in headless Chrome while the gate's vsbl:// protocol probe is
    // pending; requestSubmit() drives the very same form onSubmit handler.
    await btn.evaluate((el) => el.form.requestSubmit(el)).catch(() => {});
    try { await btn.waitFor({ state: 'hidden', timeout: 3000 }); return; } catch { if (flag('debug')) console.error('[click retry]', i, 'disabled=', await btn.isDisabled().catch(() => '?'), 'url=', btn.page().url()); }
  }
  throw new Error('could not enter the room through the UI');
}

async function openViewer(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await ctx.newPage();
  await page.addInitScript(PC_HOOK);
  if (viewerHint) await page.addInitScript(`window.__hint = ${JSON.stringify(viewerHint)};`);
  page.on('console', (m) => { if (flag('debug') || m.type() === 'error') console.error(`[viewer console ${m.type()}]`, m.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.error('[viewer pageerror]', String(e).slice(0, 300)));
  page.on('request', (r) => { if (flag('debug') && r.url().includes('socket.io')) console.error('[viewer req]', r.method(), r.url().slice(0, 120)); });
  page.on('requestfailed', (r) => { if (flag('debug')) console.error('[viewer reqfail]', r.url().slice(0, 120), r.failure()?.errorText); });
  page.on('websocket', (w) => { if (flag('debug')) console.error('[viewer ws]', w.url()); });
  await page.goto(`${webUrl}/room/${slug}`);
  const join = page.getByRole('button', { name: 'Entrar na sala' });
  await join.waitFor({ timeout: 20000 });
  await clickUntilGone(join);
  return page;
}

async function runSend() {
  // 1. host page: an Edge app window of a fixed size (capture = window) or fullscreen (capture = monitor)
  const hostUrl = pathToFileURL(path.join(here, 'latency-host.html')).href + '?title=' + encodeURIComponent(hostTitle);
  const noThrottle = ['--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
  let hostClose;
  if (captureMode === 'window') {
    const ctxHost = await chromium.launchPersistentContext('', { channel: hostChannel, headless: false, viewport: null, args: [`--app=${hostUrl}`, `--window-size=${winW},${winH}`, '--window-position=0,0', ...noThrottle] });
    hostClose = () => ctxHost.close();
  } else {
    const hostBrowser = await chromium.launch({ channel: hostChannel, headless: false, args: ['--start-fullscreen', '--kiosk', ...noThrottle] });
    await (await hostBrowser.newContext({ viewport: null })).newPage().then((p) => p.goto(hostUrl));
    hostClose = () => hostBrowser.close();
  }
  cleanups.push(hostClose);
  await sleep(2500);

  // 2. spike
  const spike = startSpike(['--fps', String(fps), '--width', '1920', '--height', '1080', '--bitrate', bitrate, ...(captureMode === 'window' ? ['--window', hostTitle] : []), ...(keyframeTest ? ['--no-initial-keyframe'] : []), ...(traceOn ? ['--trace'] : [])]);
  await spike.waitFor(/^READY$/);

  // 3. viewer
  const viewerBrowser = await chromium.launch({ channel: viewerChannel, headless: true, args: chromeArgs });
  cleanups.push(() => viewerBrowser.close());
  const joinedAt = Date.now();
  const page = await openViewer(viewerBrowser);
  try {
    await page.waitForSelector('video', { timeout: 30000 });
    await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && v.readyState >= 2; }, null, { timeout: 30000 });
  } catch (e) {
    // Diagnostics only: the viewer UI's own text (no media content) and the app's peer connection states.
    console.error('viewer never showed a decoded video. UI text:', JSON.stringify((await page.evaluate(() => document.body.innerText)).slice(0, 400)));
    console.error('pc states:', JSON.stringify(await page.evaluate(() => (window.__pcs || []).map((p) => [p.connectionState, p.iceConnectionState, p.signalingState]))));
    console.error('spike tail:\n' + spike.lines.slice(-12).join('\n'));
    throw e;
  }
  const timeToFirstFrameMs = Date.now() - joinedAt;
  console.error(`first frame after ${timeToFirstFrameMs} ms`);
  if (warmup > 0) await sleep(warmup * 1000);

  // 4. measure
  const decodeSrc = decodeBands.toString();
  const res = await page.evaluate(async ({ seconds, stripFrac, decodeSrc, forceY }) => {
    const decodeBands = new Function(`const BITS = 32; return ${decodeSrc};`)();
    const v = document.querySelector('video');
    const W = v.videoWidth, VH = v.videoHeight;
    const rows = 8;
    const cv = new OffscreenCanvas(W, rows);
    const cx = cv.getContext('2d', { willReadFrequently: true });
    const readAt = (y, nowMs) => {
      cx.drawImage(v, 0, y, W, rows, 0, 0, W, rows);
      const ts = decodeBands(cx.getImageData(0, 0, W, rows).data, W);
      lastTs = ts;
      return ((nowMs % 2 ** 32) - ts + 2 ** 32) % 2 ** 32;
    };
    let lastTs = 0;
    // Calibrate: the strip's vertical position depends on window decorations / scaling, so find the
    // rows where the decoded timestamp is plausible (0..3 s old) on most of 40 frames.
    const cand = []; for (let y = 0; y + rows <= Math.min(VH, 320); y += 4) cand.push(y);
    const hits = new Map(cand.map((y) => [y, 0]));
    let calFrames = 0; const dbg = [], dbgLum = [];
    await new Promise((resolve) => {
      const tick = () => {
        const nowMs = Date.now();
        for (const y of cand) { const d = readAt(y, Date.now()); const sd = d > 2 ** 31 ? d - 2 ** 32 : d; if (sd > -400 && sd < 3000) hits.set(y, hits.get(y) + 1); if (y === 80) dbg.push(d); }
        if (calFrames < 3) { cx.drawImage(v, 0, 80, W, rows, 0, 0, W, rows); const px = cx.getImageData(0, 0, W, rows).data; dbgLum.push(Array.from({ length: 32 }, (_, b) => Math.round(px[((b * W / 32 + W / 64) | 0) * 4]))); }
        if (++calFrames >= 40) return resolve();
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    });
    const good = forceY ? [forceY] : cand.filter((y) => hits.get(y) >= 20);
    if (!good.length) return { calibrationFailed: true, dbgLum, dbg80: dbg.slice(0, 40), hits: Object.fromEntries([...hits].filter(([, n]) => n > 0)), vw: W, vh: VH };
    const y0 = good[Math.floor(good.length / 2)];
    const lat = []; let frames = 0, bad = 0; const t0 = performance.now();
    const fr = []; // per presented frame: [dateNow, perfNow, band, receiveTime, presentationTime, expectedDisplayTime, processingDuration, rtpTimestamp, presentedFrames]
    const snap = async () => { const o = {}; for (const pc of window.__pcs || []) { (await pc.getStats()).forEach((x) => { if (x.type === 'inbound-rtp' && x.kind === 'video') for (const k of ['jitterBufferDelay', 'jitterBufferEmittedCount', 'jitterBufferTargetDelay', 'jitterBufferMinimumDelay', 'totalDecodeTime', 'framesDecoded', 'framesReceived', 'totalProcessingDelay', 'totalAssemblyTime', 'totalInterFrameDelay', 'totalSquaredInterFrameDelay', 'keyFramesDecoded', 'pliCount', 'nackCount', 'packetsLost', 'framesDropped']) o[k] = x[k]; }); } return o; };
    const s0 = await snap();
    const q0 = v.getVideoPlaybackQuality();
    await new Promise((resolve) => {
      const tick = (_n, md) => {
        const nowMs = Date.now(), pn = performance.now();
        if (pn - t0 > seconds * 1000) return resolve();
        frames++;
        const d = readAt(y0, nowMs);
        if (d < 10000) { lat.push(d); fr.push([nowMs, pn, lastTs, md.receiveTime ?? null, md.presentationTime, md.expectedDisplayTime, md.processingDuration ?? null, md.rtpTimestamp ?? null, md.presentedFrames]); } else bad++;
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    });
    const q1 = v.getVideoPlaybackQuality();
    const s1 = await snap();
    return { fr, s0, s1, stripY: y0, stripYRange: [good[0], good[good.length - 1]], lat, frames, bad, elapsed: (performance.now() - t0) / 1000, vw: W, vh: VH, dropped: q1.droppedVideoFrames - q0.droppedVideoFrames, total: q1.totalVideoFrames - q0.totalVideoFrames };
  }, { seconds, stripFrac, decodeSrc, forceY: Number(opt('force-y', 0)) });
  if (res.calibrationFailed) throw new Error('band strip not found in the video: ' + JSON.stringify(res));
  const stats = await rtcStats(page);
  const budget = traceOn ? buildBudget(spike.lines, res.fr) : null;
  const lats = res.lat.sort((a, b) => a - b);
  const csv = parseCsv(spike.lines);
  const steady = csv.slice(-Math.max(1, Math.min(csv.length, seconds)));
  const num = (k) => steady.map((r) => Number(r[k])).filter(Number.isFinite);
  const last = csv[csv.length - 1] || {};
  const result = {
    engine, mode: keyframeTest ? 'keyframe-test' : 'send', requested: `1080p${fps}`, seconds,
    viewer: { resolution: `${res.vw}x${res.vh}`, stripY: res.stripY, stripYRange: res.stripYRange, presentedFps: Math.round((res.frames / res.elapsed) * 10) / 10, framesSampled: res.frames, undecodableSamples: res.bad, droppedByBrowser: res.dropped },
    latencyHistogramMs: Object.fromEntries([...lats.reduce((m, x) => m.set(x, (m.get(x) || 0) + 1), new Map())].sort((a, b) => b[1] - a[1]).slice(0, 25).sort((a, b) => a[0] - b[0])),
    latencyMs: { p50: percentile(lats, 50), p95: percentile(lats, 95), p99: percentile(lats, 99), max: lats[lats.length - 1] ?? null, samples: lats.length },
    timeToFirstFrameMs,
    experiment: { viewerHint: viewerHint || null, spikeArgs: extraSpikeArgs, env: process.env.VSBL_EXP || null },
    statsDelta: statsDelta(res.s0, res.s1),
    budget,
    webrtcStats: stats,
    spike: {
      avgKbpsOut: avg(num('kbps_out')), avgFramesPerSec: avg(num('frames_s')), avgAudioPktsPerSec: avg(num('audio_pkts_s')),
      avgCpuPctOfOneCore: avg(num('cpu_pct_core')), writeLatencyMs: { p50: avg(num('write_lat_p50_ms')), p95: avg(num('p95')), p99max: Math.max(...num('p99'), 0) },
      lastGccEstimateKbps: Number(last.est_kbps), lastEncoderTargetKbps: Number(last.enc_target_kbps),
      pliTotal: Number(last.pli_total), keyframesWritten: Number(last.keyframes), rrLostMaxOf256: Number(last.rr_lost_max_of256), writeErrors: Number(last.write_errors),
      bitrateChanges: spike.lines.filter((l) => l.startsWith('bitrate:')).length,
      negotiated: spike.lines.filter((l) => l.startsWith('negotiated')),
      encoder: spike.lines.find((l) => l.startsWith('encoder:')),
    },
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
  if (traceOut && traceOn) writeFileSync(traceOut, JSON.stringify({ spikeTrace: spike.lines.filter((l) => l.startsWith('TR')), viewerFrames: res.fr }));
}

async function runRecv() {
  // The browser is the sharer: first joiner of a fresh room is its owner and gets the share-setup
  // gate. getDisplayMedia is replaced by an animated canvas so no screen content is involved.
  const b = await chromium.launch({ channel: viewerChannel, headless: true, args: chromeArgs });
  cleanups.push(() => b.close());
  const ctx = await b.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  await page.addInitScript(PC_HOOK);
  await page.addInitScript(() => {
    navigator.mediaDevices.getDisplayMedia = async (c) => {
      const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 720;
      const g = cv.getContext('2d'); let n = 0;
      const draw = () => { n++; g.fillStyle = `hsl(${(n * 3) % 360} 60% 40%)`; g.fillRect(0, 0, 1280, 720); g.fillStyle = '#fff'; g.fillRect((n * 7) % 1100, 200, 160, 160); g.font = '48px sans-serif'; g.fillText(String(n), 40, 80); requestAnimationFrame(draw); };
      draw();
      return cv.captureStream(30);
    };
  });
  page.on('console', (m) => { if (m.type() === 'error') console.error('[sharer console]', m.text().slice(0, 200)); });
  await page.goto(`${webUrl}/room/${slug}`);
  await clickUntilGone(page.getByRole('button', { name: 'Entrar na sala' }));
  const start = page.getByRole('button', { name: 'Iniciar compartilhamento' });
  await start.waitFor({ timeout: 20000 });
  await start.evaluate((el) => el.click()); // see clickUntilGone: real clicks get swallowed in this page
  await start.waitFor({ state: 'hidden', timeout: 15000 });
  await sleep(1500);
  const spike = startSpike(['--recv', '--seconds', String(seconds)]);
  await spike.waitFor(/^READY$/);
  await spike.waitFor(/on_track kind=video/, 30000);
  await sleep(seconds * 1000 + 1500);
  const csv = parseCsv(spike.lines);
  const last = csv[csv.length - 1] || {};
  const stats = await rtcStats(page).catch(() => ({}));
  const outStats = await page.evaluate(async () => {
    for (const pc of window.__pcs || []) {
      const rep = await pc.getStats(); let o = null;
      rep.forEach((s) => { if (s.type === 'outbound-rtp' && s.kind === 'video') o = { framesEncoded: s.framesEncoded, frameWidth: s.frameWidth, frameHeight: s.frameHeight, encoder: s.encoderImplementation, pliCount: s.pliCount, keyFramesEncoded: s.keyFramesEncoded }; });
      if (o) return o;
    }
    return null;
  });
  const decodedFps = csv.map((r) => Number(r.decoded_fps)).filter((x) => x > 0);
  const result = {
    engine, mode: 'recv', seconds,
    browserOutbound: outStats,
    spikeReceived: { rtpPackets: Number(last.rtp_packets), accessUnits: Number(last.access_units), keyframesIn: Number(last.keyframes_in), decodedFrames: Number(last.decoded_frames), decodedSize: last.decoded_size, decodeErrors: Number(last.decode_errors), audioPackets: Number(last.audio_packets), avgDecodedFps: avg(decodedFps) },
    codecLines: spike.lines.filter((l) => l.includes('on_track')),
  };
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
}

try {
  if (mode === 'recv') await runRecv(); else await runSend();
} finally {
  await cleanup();
}
process.exit(0);
