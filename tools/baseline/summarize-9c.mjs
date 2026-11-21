// Summarises the Task 9c batches (9c/<label>-<fps>-r<n>.json): all runs per condition, never just the best.
// usage: node summarize-9c.mjs <dir> [--stages]
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
const dir = process.argv[2] || '9c';
const stages = process.argv.includes('--stages');
const files = readdirSync(dir).filter((f) => /^[a-z0-9_]+-(30|60)-r\d+\.json$/i.test(f) && !f.endsWith('.trace.json'));
const groups = new Map();
for (const f of files) {
  const m = f.match(/^(.+)-(30|60)-r(\d+)\.json$/);
  const k = `${m[1]}|${m[2]}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push({ n: Number(m[3]), r: JSON.parse(readFileSync(path.join(dir, f))) });
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const rows = [...groups].sort();
console.log('condition | fps | runs p50/p95/p99 (ms) | mean p50 | mean p99 | jitter-buffer ms | IDR/s | kbps | cpu% core');
for (const [k, runs] of rows) {
  runs.sort((a, b) => a.n - b.n);
  const [label, fps] = k.split('|');
  const l = runs.map((x) => x.r.latencyMs);
  const fmt = (x) => (x == null ? '?' : Math.round(x * 10) / 10);
  console.log(`${label} | ${fps} | ${l.map((x) => `${x.p50}/${x.p95}/${x.p99}`).join(' ; ')} | ${fmt(mean(l.map((x) => x.p50)))} | ${fmt(mean(l.map((x) => x.p99)))} | ${runs.map((x) => fmt(x.r.statsDelta?.jitterBufferDelayMs)).join(',')} | ${runs.map((x) => fmt(x.r.statsDelta.keyFramesDecoded / x.r.seconds)).join(',')} | ${runs.map((x) => Math.round(x.r.spike.avgKbpsOut)).join(',')} | ${runs.map((x) => fmt(x.r.spike.avgCpuPctOfOneCore)).join(',')}`);
  if (stages) {
    const names = Object.keys(runs[0].r.budget.stages);
    for (const s of names) console.log(`    ${s}: ${runs.map((x) => { const st = x.r.budget.stages[s]; return st ? `${st.mean}/${st.p50}/${st.p95}` : '-'; }).join(' ; ')}`);
  }
}
