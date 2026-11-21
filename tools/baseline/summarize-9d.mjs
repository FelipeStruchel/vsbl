// Summarises Task 9d loss rounds (9d/<label>-<fps>-r<n>.json). usage: node summarize-9d.mjs <dir>
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
const dir = process.argv[2] || '9d';
const files = readdirSync(dir).filter((f) => /^[a-z0-9_]+-(30|60)-r\d+\.json$/i.test(f) && !f.endsWith('.trace.json'));
const g = new Map();
for (const f of files) { const m = f.match(/^(.+)-(30|60)-r(\d+)\.json$/); const k = `${m[1]}|${m[2]}`; if (!g.has(k)) g.set(k, []); g.get(k).push({ n: +m[3], r: JSON.parse(readFileSync(path.join(dir, f))) }); }
const rd = (x, d = 1) => (x == null || Number.isNaN(x) ? '?' : Math.round(x * 10 ** d) / 10 ** d);
for (const [k, runs] of [...g].sort()) {
  runs.sort((a, b) => a.n - b.n);
  const [label, fps] = k.split('|');
  const col = (fn) => runs.map((x) => { try { return fn(x.r); } catch { return '?'; } }).join(',');
  console.log(`${label} ${fps}fps  n=${runs.length}`);
  console.log(`  p50/p95/p99/max: ${col((r) => `${r.latencyMs.p50}/${r.latencyMs.p95}/${r.latencyMs.p99}/${r.latencyMs.max}`)}`);
  console.log(`  presentedFps: ${col((r) => r.viewer.presentedFps)}  droppedByBrowser: ${col((r) => r.viewer.droppedByBrowser)}  framesDropped(decoder): ${col((r) => r.statsDelta.framesDropped)}  framesDecoded: ${col((r) => r.statsDelta.framesDecoded)}`);
  console.log(`  nack: ${col((r) => r.statsDelta.nack)}  pli(viewer): ${col((r) => r.statsDelta.pli)}  pliTotal(spike): ${col((r) => r.spike.pliTotal)}  keyframesDecoded: ${col((r) => r.statsDelta.keyFramesDecoded)}  packetsLost(viewer): ${col((r) => r.statsDelta.packetsLost)}  rrLostMaxOf256: ${col((r) => r.spike.rrLostMaxOf256)}`);
  console.log(`  jitterBufferDelay ms: ${col((r) => rd(r.statsDelta.jitterBufferDelayMs))}  cpu%core: ${col((r) => rd(r.spike.avgCpuPctOfOneCore))}  kbps: ${col((r) => Math.round(r.spike.avgKbpsOut))}  bitrateChanges: ${col((r) => r.spike.bitrateChanges)}  gccKbps: ${col((r) => Math.round(r.spike.lastGccEstimateKbps))}  encTargetKbps: ${col((r) => Math.round(r.spike.lastEncoderTargetKbps))}  ttff: ${col((r) => r.timeToFirstFrameMs)}`);
}
