// Motor de audio en un Web Worker: guarda las muestras, calcula picos/RMS, detecta silencios,
// analiza la sonoridad, renderiza bloques para reproducir y exporta WAV. El hilo principal solo dibuja.
import { loadAudio } from './storage.js';
import { computePeaks, computeRmsDb, percentile, outputRmsDb, detectSilences, EnhanceChain, LoudnessMeter, WIN_SEC } from './dsp.js';
import { cumulative, renderInto, total } from './edl.js';
import { WavWriter } from './wav.js';

const S = { data: null, len: 0, sr: 48000, nch: 1, rms: null, segs: [], cum: new Float64Array(1), ver: 0, params: null, pchain: null, floor: -70 };
const XF = () => Math.round(S.sr * 0.005); // 5 ms a cada lado = microfundido de 10 ms

function post(msg, tr) { self.postMessage(msg, tr || []); }
function progress(task, frac) { post({ type: 'progress', task, frac }); }
const tick = () => new Promise(r => setTimeout(r, 0));

function ready(id, req) {
  progress('picos', 0.5);
  const peaks = computePeaks(S.data, S.len);
  S.rms = computeRmsDb(S.data, S.len, S.sr);
  S.floor = percentile(S.rms.db, 10);
  S.params = null; S.pchain = null;
  const tr = [];
  const lv = peaks.map(l => { tr.push(l.min.buffer, l.max.buffer); return { block: l.block, min: l.min, max: l.max }; });
  progress('picos', 1);
  post({ type: 'loaded', req, id, length: S.len, sr: S.sr, nch: S.nch, peaks: lv, floorDb: S.floor }, tr);
}

function block(n) { const a = []; for (let c = 0; c < S.nch; c++) a.push(new Float32Array(n)); return a; }

function samplingRanges(T) {
  const lim = S.sr * 60 * 15;
  if (T <= lim) return [[0, T]];
  const win = S.sr * 6, k = 50, r = [];
  for (let i = 0; i < k; i++) { const a = Math.floor((T - win) * i / (k - 1)); r.push([a, a + win]); }
  return r;
}

async function measure(T, chain) {
  const meter = new LoudnessMeter(S.sr, S.nch);
  const ranges = samplingRanges(T);
  const B = 32768, buf = block(B), warm = Math.round(S.sr * 0.5);
  let doneN = 0, all = 0;
  for (const [a, b] of ranges) all += b - a;
  for (const [a, b] of ranges) {
    if (chain) chain.reset();
    meter.breakBlock();
    let p = ranges.length > 1 ? Math.max(0, a - warm) : a;
    while (p < b) {
      const n = Math.min(B, b - p);
      renderInto(S.data, S.len, S.segs, S.cum, p, n, buf, XF());
      if (chain) chain.process(buf, n);
      if (p >= a) meter.push(buf, n);
      else if (p + n > a) { const off = a - p; meter.push(buf.map(x => x.subarray(off)), n - off); }
      if (p >= a) doneN += n;
      p += n;
      if ((doneN & 0xFFFFF) < B) { progress('analisis', doneN / all / 2 + (chain ? 0.5 : 0)); await tick(); }
    }
  }
  return meter.integrated();
}

async function analyze() {
  const T = total(S.segs);
  const expThr = Math.min(-35, Math.max(-80, S.floor + 8));
  const L1 = await measure(T, null);
  const preGainDb = isFinite(L1) ? Math.max(-20, Math.min(30, -20 - L1)) : 0;
  const chain = new EnhanceChain(S.sr, S.nch, { expThr, preGainDb, useFinal: false });
  const L2 = await measure(T, chain);
  const finalGainDb = isFinite(L2) ? Math.max(-20, Math.min(30, -16 - L2)) : 0;
  S.params = { expThr, preGainDb, finalGainDb, useFinal: true };
  S.pchain = new EnhanceChain(S.sr, S.nch, S.params);
  progress('analisis', 1);
  return { L1, L2, ...S.params, approx: samplingRanges(T).length > 1 };
}

async function exportWav(bits, enh) {
  const T = total(S.segs);
  const chain = enh && S.params ? new EnhanceChain(S.sr, S.nch, S.params) : null;
  const delay = chain ? chain.la : 0;
  const w = new WavWriter(S.sr, S.nch, bits);
  const meter = new LoudnessMeter(S.sr, S.nch);
  const B = 65536, buf = block(B);
  let p = 0, skip = delay, peak = 0;
  const end = T + delay;
  while (p < end) {
    const n = Math.min(B, end - p);
    renderInto(S.data, S.len, S.segs, S.cum, p, n, buf, XF());
    if (chain) chain.process(buf, n);
    let view = buf, m = n;
    if (skip > 0) { const off = Math.min(skip, n); view = buf.map(x => x.subarray(off)); m = n - off; skip -= off; }
    if (m > 0) {
      for (let c = 0; c < S.nch; c++) { const d = view[c]; for (let i = 0; i < m; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > peak) peak = a; } }
      w.push(view, m);
      meter.push(view, m);
    }
    p += n;
    progress('exportar', p / end);
    await tick();
  }
  return { blob: w.blob(), lufs: meter.integrated(), peakDb: 20 * Math.log10(Math.max(peak, 1e-9)) };
}

self.onmessage = async (ev) => {
  const m = ev.data;
  try {
    switch (m.type) {
      case 'load': {
        progress('cargar', 0);
        const a = await loadAudio(m.id, m.nch);
        S.data = a.data; S.len = a.length; S.sr = m.sr; S.nch = m.nch;
        ready(m.id, m.req);
        break;
      }
      case 'loadData':
        S.data = m.data; S.len = m.data[0].length; S.sr = m.sr; S.nch = m.data.length;
        ready(m.id, m.req);
        break;
      case 'edl':
        S.segs = m.segs; S.cum = cumulative(m.segs); S.ver = m.ver;
        break;
      case 'render': {
        if (!S.data) break;
        const raw = block(m.n);
        renderInto(S.data, S.len, S.segs, S.cum, m.outStart, m.n, raw, XF());
        let proc = null;
        if (m.enh && S.pchain) {
          if (m.reset) S.pchain.reset();
          proc = raw.map(x => x.slice());
          S.pchain.process(proc, m.n);
        }
        const tr = raw.map(x => x.buffer);
        if (proc) for (const x of proc) tr.push(x.buffer);
        post({ type: 'block', req: m.req, gen: m.gen, outStart: m.outStart, n: m.n, raw, proc }, tr);
        break;
      }
      case 'silences': {
        const db = outputRmsDb(S.rms, S.segs);
        const sug = percentile(db, 10) + 6;
        const thr = m.opts.thr == null ? sug : m.opts.thr;
        const list = detectSilences(db, WIN_SEC, { ...m.opts, thr });
        post({ type: 'silences', req: m.req, list, thr, suggested: sug });
        break;
      }
      case 'analyze': {
        const r = await analyze();
        post({ type: 'analyzed', req: m.req, ...r });
        break;
      }
      case 'export': {
        const r = await exportWav(m.bits, m.enh);
        post({ type: 'exported', req: m.req, ...r });
        break;
      }
    }
  } catch (e) {
    post({ type: 'error', req: m.req, message: String(e && e.message || e) });
  }
};
