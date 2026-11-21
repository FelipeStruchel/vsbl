// Latency budget (Task 9c): joins the spike's --trace lines (QPC us) with the viewer's per-frame
// requestVideoFrameCallback metadata (performance.now ms) on the host-page band timestamp.
// All times are mapped to epoch ms: sender via the TRCLOCK pair, viewer via median(Date.now()-performance.now()).
// Only band values and timings are used; no pixels.
export function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}
const stat = (a) => {
  const s = a.filter(Number.isFinite).sort((x, y) => x - y);
  if (!s.length) return null;
  const r = (x) => Math.round(x * 100) / 100;
  return { mean: r(s.reduce((x, y) => x + y, 0) / s.length), p50: r(pct(s, 50)), p95: r(pct(s, 95)), p99: r(pct(s, 99)), n: s.length };
};

export function statsDelta(s0, s1) {
  if (!s0 || !s1) return null;
  const d = (k) => (s1[k] ?? 0) - (s0[k] ?? 0);
  const per = (num, den) => (d(den) > 0 ? (d(num) / d(den)) * 1000 : null);
  return {
    framesDecoded: d('framesDecoded'),
    jitterBufferDelayMs: per('jitterBufferDelay', 'jitterBufferEmittedCount'),
    jitterBufferTargetDelayMs: per('jitterBufferTargetDelay', 'jitterBufferEmittedCount'),
    jitterBufferMinimumDelayMs: per('jitterBufferMinimumDelay', 'jitterBufferEmittedCount'),
    decodeMs: per('totalDecodeTime', 'framesDecoded'),
    processingDelayMs: per('totalProcessingDelay', 'framesDecoded'),
    assemblyMs: per('totalAssemblyTime', 'framesDecoded'),
    interFrameDelayMs: per('totalInterFrameDelay', 'framesDecoded'),
    keyFramesDecoded: d('keyFramesDecoded'), pli: d('pliCount'), nack: d('nackCount'), packetsLost: d('packetsLost'), framesDropped: d('framesDropped'),
  };
}

export function buildBudget(spikeLines, viewerFrames) {
  const clk = spikeLines.find((l) => l.startsWith('TRCLOCK,'));
  if (!clk || !viewerFrames?.length) return { error: 'no clock pair or no viewer frames' };
  const [, epochUs, clkQpc] = clk.split(',').map(Number);
  const q2e = (q) => (epochUs + (q - clkQpc)) / 1000; // QPC us -> epoch ms
  const cap = new Map(), wr = new Map();
  for (const l of spikeLines) {
    const f = l.split(',');
    if (f[0] === 'TRC') {
      const [, seq, qpc, tcb, t0, t1, band, key] = f.map(Number);
      cap.set(seq, { qpc, tcb, t0, t1, band, key });
    } else if (f[0] === 'TRW') {
      const [, seq, w0, w1, bytes, key] = f.map(Number);
      wr.set(seq, { w0, w1, bytes, key });
    }
  }
  const byBand = new Map();
  for (const [seq, c] of [...cap].sort((a, b) => a[0] - b[0])) if (c.band >= 0 && wr.has(seq) && !byBand.has(c.band)) byBand.set(c.band, { seq, ...c, ...wr.get(seq) });
  const offs = viewerFrames.map((f) => f[0] - f[1]).sort((a, b) => a - b);
  const v2e = offs[Math.floor(offs.length / 2)] + 0.5; // perf ms -> epoch ms (Date.now() floors to ms)
  const S = { paint_to_wgc: [], wgc_to_enc_start: [], encode: [], enc_end_to_write: [], write_sample: [], write_to_receive: [], receive_to_presentation: [], presentation_to_callback: [], total: [], decode_processing: [], display_after_presentation: [], keyframe_total: [] };
  let joined = 0, noRecv = 0;
  for (const [now, pn, band, recv, pres, disp, proc] of viewerFrames) {
    const r = byBand.get(band);
    if (!r) continue;
    if (recv == null || recv <= 0) { noRecv++; continue; }
    joined++;
    const B = ((now % 2 ** 32) - band + 2 ** 32) % 2 ** 32; // glass-to-glass as the harness measures it
    const tot = B;
    const bandEpoch = now - tot; // exact epoch ms of the band (same quantisation as the viewer's number)
    const capE = q2e(r.qpc), t0E = q2e(r.t0), t1E = q2e(r.t1), w0E = q2e(r.w0), w1E = q2e(r.w1);
    const recvE = recv + v2e, presE = pres + v2e, dispE = disp + v2e;
    S.paint_to_wgc.push(capE - bandEpoch);
    S.wgc_to_enc_start.push(t0E - capE);
    S.encode.push(t1E - t0E);
    S.enc_end_to_write.push(w0E - t1E);
    S.write_sample.push(w1E - w0E);
    S.write_to_receive.push(recvE - w1E);
    S.receive_to_presentation.push(presE - recvE);
    S.presentation_to_callback.push(now - presE);
    S.total.push(tot);
    if (proc != null) S.decode_processing.push(proc * 1000);
    S.display_after_presentation.push(dispE - presE);
  }
  const stages = Object.fromEntries(Object.entries(S).map(([k, v]) => [k, stat(v)]));
  const sumKeys = ['paint_to_wgc', 'wgc_to_enc_start', 'encode', 'enc_end_to_write', 'write_sample', 'write_to_receive', 'receive_to_presentation', 'presentation_to_callback'];
  const sumMean = sumKeys.reduce((a, k) => a + (stages[k]?.mean ?? 0), 0);
  return { joinedFrames: joined, viewerFrames: viewerFrames.length, senderFrames: cap.size, noReceiveTime: noRecv, stages, sumOfStageMeansMs: Math.round(sumMean * 100) / 100, sumKeys, note: 'processingDuration (decode_processing) is a sub-part of receive_to_presentation; display_after_presentation is expectedDisplayTime-presentationTime (informational, headless viewer).' };
}
