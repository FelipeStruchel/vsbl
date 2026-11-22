// Headless host e2e (Task 15, Step 2): real vsbl-headless.exe (Session + libwebrtc + real capture) -> real
// signaling server -> TWO real web viewers (system Chrome). Run with WINDOWS node (host window, capture,
// viewers share the machine):
//
//   VSBL_NODE_SCRIPT=e2e-headless.mjs tools/baseline/run-win.sh --headless-exe 'C:\t\lw\release\vsbl-headless.exe' --out e2e.json
//   (or tools/baseline/e2e-headless.sh, which also starts signaling/PG/vite in WSL)
//
// Checks (each printed as PASS/FAIL in the JSON `checks`):
//   1. both viewers decode video and receive audio (inbound-rtp audio bytes increase; the host page plays a
//      quiet 440 Hz tone, so energy > 0 is reported too -- see --no-tone);
//   2. `switch window` (1080p window -> 720p-size window -> back) keeps BOTH viewers; resolution change is observed;
//   3. the host's signaling socket is killed for 5 s (a TCP proxy between headless and the real server drops every
//      connection and refuses new ones); per viewer we report how long the video stopped and whether it resumed.
// Only counters/timestamps are recorded; no frame is written to disk.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i < 0 ? d : args[i + 1]; };
const flag = (n) => args.includes('--' + n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const exe = opt('headless-exe', 'C:\\t\\lw\\release\\vsbl-headless.exe');
const serverUrl = opt('signal', 'http://localhost:8080'); // the real server (proxy target)
const proxyPort = Number(opt('proxy-port', 18090));
const webUrl = opt('web', 'http://localhost:5173');
const fps = Number(opt('fps', 30));
const outageMs = Number(opt('outage-ms', 5000));
const out = opt('out', null);
const noTone = flag('no-tone');
const skipOutage = flag('skip-outage');
const settleMs = Number(opt('settle-s', 45)) * 1000; // max wait for recovery after the outage
const viewerChannel = opt('channel', 'chrome');
const hostChannel = opt('host-channel', 'msedge');
// NB the headless matches window titles by substring: T2 must not contain T1.
const T1 = 'vsbl-bench-host', T2 = 'vsbl-alt-window';
const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
const slug = Array.from({ length: 12 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('');

const cleanups = [];
async function cleanup() { for (const c of cleanups.reverse()) { try { await c(); } catch { /* best effort */ } } }
process.on('SIGINT', async () => { await cleanup(); process.exit(130); });
const log = (...a) => console.error('[e2e]', ...a);

// ---------- TCP proxy between the host and the real signaling server ----------
function startProxy() {
  const socks = new Set(); let paused = false;
  const srv = net.createServer((c) => {
    if (paused) return c.destroy();
    const u = new URL(serverUrl);
    const up = net.connect({ host: u.hostname, port: Number(u.port || 80) });
    socks.add(c); socks.add(up);
    const drop = () => { c.destroy(); up.destroy(); socks.delete(c); socks.delete(up); };
    c.on('error', drop); up.on('error', drop); c.on('close', drop); up.on('close', drop);
    c.pipe(up); up.pipe(c);
  });
  srv.listen(proxyPort, '127.0.0.1');
  cleanups.push(() => { for (const s of socks) s.destroy(); srv.close(); });
  return {
    url: `http://127.0.0.1:${proxyPort}`,
    async outage(ms) { paused = true; for (const s of socks) s.destroy(); socks.clear(); await sleep(ms); paused = false; },
  };
}

// ---------- headless process ----------
function startHeadless(signal, extra) {
  if (!existsSync(exe)) throw new Error(`headless exe not found: ${exe}`);
  const a = ['--signal', signal, '--room', slug, '--source', 'window', '--window', T1, '--quality', '1080p', '--fps', String(fps), ...extra];
  log('spawn', exe, a.join(' '));
  const child = spawn(exe, a, { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = []; const waiters = []; let buf = ''; let exited = null;
  const t0 = Date.now();
  const onData = (d) => {
    buf += d.toString(); let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
      lines.push({ t: Date.now(), line });
      for (const w of [...waiters]) if (w.re.test(line)) { waiters.splice(waiters.indexOf(w), 1); w.res(line); }
    }
  };
  child.stdout.on('data', onData); child.stderr.on('data', onData);
  child.on('exit', (c) => { exited = c; for (const w of waiters) w.rej(new Error(`headless exited (${c}) before ${w.re}`)); });
  const waitFor = (re, ms = 30000) => new Promise((res, rej) => {
    const hit = lines.find((l) => re.test(l.line)); if (hit) return res(hit.line);
    if (exited !== null) return rej(new Error(`headless already exited (${exited})`));
    const w = { re, res, rej }; waiters.push(w);
    setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); rej(new Error(`timeout waiting for ${re}\n${lines.slice(-15).map((l) => l.line).join('\n')}`)); } }, ms);
  });
  const send = (cmd) => child.stdin.write(cmd + '\n');
  const kill = async () => { if (exited === null) { try { send('quit'); } catch { /* */ } await sleep(1500); if (exited === null) child.kill(); await sleep(300); } };
  cleanups.push(kill);
  return { lines, waitFor, send, kill, t0, exited: () => exited };
}

// ---------- viewer page instrumentation ----------
const PC_HOOK = `(() => {
  const Orig = window.RTCPeerConnection; window.__pcs = [];
  window.RTCPeerConnection = function (...a) { const pc = new Orig(...a); window.__pcs.push(pc); return pc; };
  window.RTCPeerConnection.prototype = Orig.prototype; Object.setPrototypeOf(window.RTCPeerConnection, Orig);
  // presented-frame timeline (Date.now) over every <video> that ever shows up, plus a 250 ms stats series
  window.__frames = []; window.__series = []; const seen = new WeakSet();
  // audio content: the app plays muted, so inbound totalAudioEnergy stays 0; measure the received track with WebAudio
  window.__rmsMax = 0;
  const tap = (v) => { try { const st = v.srcObject; if (!st || !st.getAudioTracks().length || v.__tap === st) return; v.__tap = st;
    const ac = new AudioContext(); ac.resume().catch(() => {}); const an = ac.createAnalyser(); an.fftSize = 2048;
    ac.createMediaStreamSource(new MediaStream(st.getAudioTracks())).connect(an); const buf = new Float32Array(an.fftSize);
    setInterval(() => { an.getFloatTimeDomainData(buf); let e = 0; for (const x of buf) e += x * x; window.__rmsMax = Math.max(window.__rmsMax, Math.sqrt(e / buf.length)); }, 100); } catch {} };
  const attach = (v) => { tap(v); if (seen.has(v)) return; seen.add(v);
    const tick = () => { window.__frames.push([Date.now(), v.videoWidth, v.videoHeight]); v.requestVideoFrameCallback(tick); };
    v.requestVideoFrameCallback(tick); };
  setInterval(async () => {
    document.querySelectorAll('video').forEach((v) => { tap(v); attach(v); });
    let vdec = 0, vb = 0, ab = 0, ae = 0, ap = 0; const st = [];
    for (const pc of window.__pcs) {
      st.push(pc.connectionState);
      if (pc.connectionState === 'closed') continue;
      try { (await pc.getStats()).forEach((s) => { if (s.type !== 'inbound-rtp') return;
        if (s.kind === 'video') { vdec += s.framesDecoded || 0; vb += s.bytesReceived || 0; }
        else if (s.kind === 'audio') { ab += s.bytesReceived || 0; ae += s.totalAudioEnergy || 0; ap += s.packetsReceived || 0; } }); } catch {}
    }
    const v = document.querySelector('video');
    window.__series.push({ rms: window.__rmsMax, t: Date.now(), vdec, vb, ab, ap, ae, pcs: st, nPc: window.__pcs.length, vw: v?.videoWidth || 0, vh: v?.videoHeight || 0, ui: document.body.innerText.slice(0, 60).replace(/\\s+/g, ' ') });
  }, 250);
})();`;

async function openViewer(browser, name) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  await page.addInitScript(PC_HOOK);
  page.on('console', (m) => { if (m.type() === 'error' || flag('debug')) log(`[${name} console ${m.type()}]`, m.text().slice(0, 200)); });
  page.on('pageerror', (e) => log(`[${name} pageerror]`, String(e).slice(0, 200)));
  const t0 = Date.now();
  await page.goto(`${webUrl}/room/${slug}`);
  const join = page.getByRole('button', { name: 'Entrar na sala' });
  await join.waitFor({ timeout: 20000 });
  for (let i = 0; i < 6; i++) {
    await sleep(1000);
    await join.evaluate((el) => el.form.requestSubmit(el)).catch(() => {});
    try { await join.waitFor({ state: 'hidden', timeout: 3000 }); break; } catch { /* retry */ }
  }
  const joinedAt = Date.now();
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.videoWidth > 0 && v.readyState >= 2; }, null, { timeout: 40000 });
  return { name, page, ctx, loadMs: joinedAt - t0, firstFrameMs: Date.now() - joinedAt };
}

const series = (v) => v.page.evaluate(() => window.__series);
const frames = (v) => v.page.evaluate(() => window.__frames);
const maxGap = (fr, from, to) => { // longest interval without a presented frame within [from, to]
  const ts = fr.map((f) => f[0]).filter((t) => t >= from - 1500 && t <= to + 120000).sort((a, b) => a - b);
  let best = { gapMs: 0, from: null, to: null };
  for (let i = 1; i < ts.length; i++) { const g = ts[i] - ts[i - 1]; if (ts[i] >= from && ts[i - 1] <= to + 120000 && g > best.gapMs) best = { gapMs: g, from: ts[i - 1], to: ts[i] }; }
  return best;
};

async function main() {
  const checks = {}; const result = { slug, fps, checks };
  const hostUrl = (title, tone) => pathToFileURL(path.join(here, 'latency-host.html')).href + '?title=' + encodeURIComponent(title) + (tone ? '&tone=1' : '');
  const noThrottle = ['--autoplay-policy=no-user-gesture-required', '--disable-features=CalculateNativeWinOcclusion', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'];
  // host window 1 (1920x1080 capture) and window 2 (1280x720 capture) -- both our own, never a user window
  const w1 = await chromium.launchPersistentContext('', { channel: hostChannel, headless: false, viewport: null, ignoreDefaultArgs: ['--mute-audio'], args: [`--app=${hostUrl(T1, !noTone)}`, '--window-size=1934,1088', '--window-position=0,0', ...noThrottle] });
  cleanups.push(() => w1.close());
  const w2 = await chromium.launchPersistentContext('', { channel: hostChannel, headless: false, viewport: null, args: [`--app=${hostUrl(T2, false)}`, '--window-size=1294,728', '--window-position=60,60', ...noThrottle] });
  cleanups.push(() => w2.close());
  await sleep(3000);
  if (!noTone) { // the tone page needs a running AudioContext (autoplay flag set, but make sure and report)
    const hp = w1.pages()[0];
    result.hostTone = await hp.evaluate(async () => { const ac = window.__ac; if (!ac) return 'no-audiocontext'; try { await ac.resume(); } catch {} return ac.state; }).catch((e) => 'eval-failed: ' + e);
    log('host tone AudioContext:', result.hostTone);
  }

  const proxy = startProxy();
  const host = startHeadless(proxy.url, []);
  await host.waitFor(/^READY$/);
  log('host READY');

  const vb = await chromium.launch({ channel: viewerChannel, headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--disable-features=WebRtcHideLocalIpsWithMdns'] });
  cleanups.push(() => vb.close());
  const A = await openViewer(vb, 'A');
  const B = await openViewer(vb, 'B');
  result.firstFrame = { A: { loadMs: A.loadMs, joinToFrameMs: A.firstFrameMs }, B: { loadMs: B.loadMs, joinToFrameMs: B.firstFrameMs } };
  log('both viewers have video', JSON.stringify(result.firstFrame));

  // ---- 1. steady state: video + audio on both ----
  await sleep(2000);
  const s0 = { A: (await series(A)).at(-1), B: (await series(B)).at(-1) };
  await sleep(8000);
  const s1 = { A: (await series(A)).at(-1), B: (await series(B)).at(-1) };
  result.steady = {};
  for (const k of ['A', 'B']) {
    const d = { videoFramesDecoded: s1[k].vdec - s0[k].vdec, audioBytes: s1[k].ab - s0[k].ab, audioPackets: s1[k].ap - s0[k].ap, audioEnergyDelta: s1[k].ae - s0[k].ae, audioRmsMax: s1[k].rms, size: `${s1[k].vw}x${s1[k].vh}` };
    result.steady[k] = d;
    checks[`${k}.video`] = d.videoFramesDecoded > 100 ? 'PASS' : 'FAIL';
    checks[`${k}.audioBytesIncrease`] = d.audioBytes > 0 ? 'PASS' : 'FAIL';
    checks[`${k}.audioContent`] = noTone ? 'UNASSERTED' : d.audioRmsMax > 0.001 ? 'PASS' : `FAIL (rms ${d.audioRmsMax}: tone not heard on the received track)`;
  }

  // ---- 2. switch_source keeps both viewers (window1 1080p -> window2 720p-size -> window1) ----
  const sw = [];
  for (const [title, label] of [[T2, 'to-720p-window'], [T1, 'back-to-1080p-window']]) {
    const before = { A: await series(A), B: await series(B) };
    const tCmd = Date.now();
    host.send(`switch window ${title}`);
    const reply = await host.waitFor(new RegExp(`SWITCH-(OK|ERR).*`), 15000).catch((e) => String(e));
    // wait until each viewer shows the expected size and frames flow
    const wantW = title === T2 ? 1280 : 1920;
    const per = {};
    for (const v of [A, B]) {
      let ok = false;
      for (let i = 0; i < 80 && !ok; i++) { const s = (await series(v)).at(-1); ok = s.vw === wantW; if (!ok) await sleep(250); }
    }
    await sleep(3000);
    for (const v of [A, B]) {
      const fr = await frames(v);
      const after = await series(v);
      per[v.name] = { sizeAfter: `${after.at(-1).vw}x${after.at(-1).vh}`, resized: after.at(-1).vw === wantW, gap: maxGap(fr, tCmd - 100, tCmd + 8000), pcCount: after.at(-1).nPc, pcStates: after.at(-1).pcs, framesLast2s: fr.filter((f) => f[0] > Date.now() - 2000).length };
    }
    sw.push({ label, reply, ...per });
    checks[`switch.${label}`] = ['A', 'B'].every((k) => per[k].resized && per[k].framesLast2s > 40 && per[k].pcCount === 1) ? 'PASS' : 'FAIL';
    await sleep(2000);
  }
  result.switch = sw;

  // ---- 3. signaling outage ----
  if (!skipOutage) {
    const t0 = Date.now();
    const hostMark = host.lines.length;
    log(`killing the host signaling socket for ${outageMs} ms`);
    await proxy.outage(outageMs);
    const t1 = Date.now();
    log('proxy back');
    // wait until both viewers show frames for 3 s in a row after the outage, or give up
    const resumeBy = Date.now() + settleMs;
    const resumed = {};
    while (Date.now() < resumeBy && Object.keys(resumed).length < 2) {
      for (const v of [A, B]) {
        if (resumed[v.name]) continue;
        const fr = await frames(v);
        const post = fr.filter((f) => f[0] > t1 - 500).map((f) => f[0]);
        // resumed = a frame run covering >= 3 s with no gap > 700 ms, ending near now
        const recent = fr.filter((f) => f[0] > Date.now() - 3200);
        if (recent.length > 30 && post.length) resumed[v.name] = true;
      }
      await sleep(500);
    }
    await sleep(4000);
    result.outage = { outageMs, startedAtMs: 0, restoredAtMs: t1 - t0 };
    for (const v of [A, B]) {
      const fr = await frames(v); const ser = await series(v);
      const g = maxGap(fr, t0, t1 + settleMs);
      const afterSer = ser.filter((s) => s.t >= t0);
      const states = [...new Set(afterSer.map((s) => s.pcs.join('/')))];
      result.outage[v.name] = {
        maxVideoGapMs: g.gapMs, gapStartedAfterOutageStartMs: g.from == null ? null : g.from - t0, resumedAfterOutageStartMs: g.to == null ? null : g.to - t0,
        resumedAfterSocketBackMs: g.to == null ? null : g.to - t1, pcCreatedDuring: ser.at(-1).nPc - (afterSer[0]?.nPc ?? 0), pcStateSequence: states,
        audioBytesGrewAfter: ser.at(-1).ab > (afterSer[0]?.ab ?? 0), uiNow: ser.at(-1).ui, framesInLast3s: fr.filter((f) => f[0] > Date.now() - 3000).length,
      };
    }
    result.outage.hostLog = host.lines.slice(hostMark).filter((l) => /SIGNALING|PEER-STATE|PEERS|room-joined|LIVE|offer/i.test(l.line)).map((l) => `+${l.t - t0}ms ${l.line}`);
    for (const k of ['A', 'B']) {
      const o = result.outage[k];
      checks[`outage.${k}.recovered`] = o.framesInLast3s > 30 ? 'PASS' : 'FAIL';
      checks[`outage.${k}.mediaNotCut(<=2s)`] = o.maxVideoGapMs <= 2000 ? 'PASS' : `FAIL (${o.maxVideoGapMs} ms gap)`;
    }
  }

  result.hostLogTail = host.lines.slice(-25).map((l) => l.line);
  result.hostExit = host.exited();
  console.log(JSON.stringify(result, null, 2));
  if (out) writeFileSync(out, JSON.stringify(result, null, 2));
}

main().then(async () => { await cleanup(); process.exit(0); }).catch(async (e) => { console.error(e); await cleanup(); process.exit(1); });
