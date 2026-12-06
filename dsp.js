// DSP en JS puro: picos para dibujar, RMS por ventanas, detección de silencios,
// medición de sonoridad (ITU-R BS.1770: filtro K + gating) y cadena de mejora de voz.

// ---------- Picos multinivel (min/max por bloque sobre la mezcla mono) ----------
export function computePeaks(chs, len, base = 64) {
  const nb = Math.ceil(len / base);
  const mn = new Float32Array(nb), mx = new Float32Array(nb);
  const nch = chs.length;
  for (let b = 0; b < nb; b++) {
    const s = b * base, e = Math.min(len, s + base);
    let lo = Infinity, hi = -Infinity;
    if (nch === 1) {
      const d = chs[0];
      for (let i = s; i < e; i++) { const x = d[i]; if (x < lo) lo = x; if (x > hi) hi = x; }
    } else {
      for (let i = s; i < e; i++) {
        let x = 0;
        for (let c = 0; c < nch; c++) x += chs[c][i];
        x /= nch;
        if (x < lo) lo = x; if (x > hi) hi = x;
      }
    }
    mn[b] = lo; mx[b] = hi;
  }
  const levels = [{ block: base, min: mn, max: mx }];
  let cur = levels[0];
  while (cur.min.length > 4) {
    const n = Math.ceil(cur.min.length / 4);
    const a = new Float32Array(n), z = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let lo = Infinity, hi = -Infinity;
      for (let k = i * 4; k < Math.min(cur.min.length, i * 4 + 4); k++) {
        if (cur.min[k] < lo) lo = cur.min[k];
        if (cur.max[k] > hi) hi = cur.max[k];
      }
      a[i] = lo; z[i] = hi;
    }
    cur = { block: cur.block * 4, min: a, max: z };
    levels.push(cur);
  }
  return levels;
}

// min/max de la mezcla en [s,e) de la fuente usando solo los picos (el hilo principal no tiene las muestras).
export function rangeMinMax(peaks, s, e, out) {
  let lo = Infinity, hi = -Infinity;
  const span = e - s;
  let L = peaks[0];
  for (let k = peaks.length - 1; k >= 0; k--) { if (peaks[k].block * 2 <= span) { L = peaks[k]; break; } }
  const b0 = Math.floor(s / L.block), b1 = Math.min(L.min.length, Math.max(b0 + 1, Math.ceil(e / L.block)));
  for (let b = b0; b < b1; b++) {
    if (L.min[b] < lo) lo = L.min[b];
    if (L.max[b] > hi) hi = L.max[b];
  }
  if (lo === Infinity) { lo = 0; hi = 0; }
  out[0] = lo; out[1] = hi;
}

// ---------- RMS por ventanas (dBFS) ----------
export const WIN_SEC = 0.01;
export function computeRmsDb(chs, len, sr) {
  const win = Math.max(1, Math.round(sr * WIN_SEC));
  const n = Math.ceil(len / win);
  const out = new Float32Array(n);
  const nch = chs.length;
  for (let w = 0; w < n; w++) {
    const s = w * win, e = Math.min(len, s + win);
    let acc = 0;
    for (let i = s; i < e; i++) {
      let x = 0;
      for (let c = 0; c < nch; c++) x += chs[c][i];
      x /= nch;
      acc += x * x;
    }
    const ms = acc / Math.max(1, e - s);
    out[w] = ms > 1e-12 ? 10 * Math.log10(ms) : -120;
  }
  return { db: out, win };
}

export function percentile(arr, p) {
  const a = Float32Array.from(arr).sort();
  if (!a.length) return -120;
  const idx = Math.min(a.length - 1, Math.max(0, Math.floor((p / 100) * (a.length - 1))));
  return a[idx];
}

// Construye el array de dB en el dominio de salida (tras el EDL) mapeando cada ventana de salida a la fuente.
export function outputRmsDb(rms, segs) {
  const win = rms.win;
  let total = 0;
  for (const g of segs) total += g[1] - g[0];
  const n = Math.ceil(total / win);
  const out = new Float32Array(n);
  let w = 0, segOut = 0;
  for (const g of segs) {
    const segLen = g[1] - g[0];
    while (w < n && w * win < segOut + segLen) {
      const src = g[0] + (w * win - segOut);
      const sw = Math.min(rms.db.length - 1, Math.floor(src / win));
      out[w] = rms.db[sw];
      w++;
    }
    segOut += segLen;
  }
  return out;
}

// Detección con histéresis: entra en silencio bajo thr, sale cuando supera thr + hyst.
// Devuelve silencios (segundos de salida) con el tramo a recortar [cutA, cutB].
export function detectSilences(db, winSec, o) {
  const thr = o.thr, hyst = o.hyst != null ? o.hyst : 3;
  const res = [];
  let inSil = false, start = 0;
  const close = (endW) => {
    const a = start * winSec, b = endW * winSec;
    if (b - a >= o.minSil) {
      const keepTotal = Math.max(o.keep, o.padB + o.padA);
      const extra = keepTotal - (o.padB + o.padA);
      const cutA = a + o.padB + extra / 2;
      const cutB = b - o.padA - extra / 2;
      if (cutB - cutA >= 0.02) res.push({ a, b, cutA, cutB, on: true });
    }
  };
  for (let w = 0; w < db.length; w++) {
    const v = db[w];
    if (!inSil) {
      if (v < thr) { inSil = true; start = w; }
    } else if (v >= thr + hyst) {
      inSil = false;
      close(w);
    }
  }
  if (inSil) close(db.length);
  return res;
}

// ---------- Biquad (forma directa II transpuesta) ----------
export class Biquad {
  constructor(b0, b1, b2, a1, a2) { this.set(b0, b1, b2, a1, a2); this.z1 = 0; this.z2 = 0; }
  set(b0, b1, b2, a1, a2) { this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2; }
  reset() { this.z1 = 0; this.z2 = 0; }
  static highpass(fs, f0, q) {
    const w = 2 * Math.PI * f0 / fs, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
    const a0 = 1 + al;
    return new Biquad((1 + cs) / 2 / a0, -(1 + cs) / a0, (1 + cs) / 2 / a0, -2 * cs / a0, (1 - al) / a0);
  }
}

// Coeficientes del filtro K de BS.1770 para cualquier frecuencia de muestreo (mismas fórmulas que libebur128).
export function kFilters(fs) {
  let f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
  let K = Math.tan(Math.PI * f0 / fs);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const s1 = new Biquad((Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0,
    2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan(Math.PI * f0 / fs);
  a0 = 1 + K / Q + K * K;
  const s2 = new Biquad(1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0);
  return [s1, s2];
}

// Medidor de sonoridad integrada (LUFS): bloques de 400 ms con 75 % de solape, gate absoluto -70 y relativo -10.
export class LoudnessMeter {
  constructor(fs, nch) {
    this.fs = fs; this.nch = nch;
    this.f = []; for (let c = 0; c < nch; c++) this.f.push(kFilters(fs));
    this.sub = Math.round(fs * 0.1); // sub-bloques de 100 ms
    this.acc = 0; this.cnt = 0;
    this.subs = []; // energía media por sub-bloque (suma de canales)
  }
  reset() { for (const p of this.f) { p[0].reset(); p[1].reset(); } this.acc = 0; this.cnt = 0; this.subs = []; }
  // Corta la continuidad (para mediciones por muestras salteadas).
  breakBlock() { this.acc = 0; this.cnt = 0; this.subs.push(NaN); }
  push(chs, n) {
    const nch = this.nch;
    for (let i = 0; i < n; i++) {
      let e = 0;
      for (let c = 0; c < nch; c++) {
        const s1 = this.f[c][0], s2 = this.f[c][1];
        const x = chs[c][i];
        let y = s1.b0 * x + s1.z1; s1.z1 = s1.b1 * x - s1.a1 * y + s1.z2; s1.z2 = s1.b2 * x - s1.a2 * y;
        const u = y;
        y = s2.b0 * u + s2.z1; s2.z1 = s2.b1 * u - s2.a1 * y + s2.z2; s2.z2 = s2.b2 * u - s2.a2 * y;
        e += y * y;
      }
      this.acc += e;
      if (++this.cnt === this.sub) { this.subs.push(this.acc / this.sub); this.acc = 0; this.cnt = 0; }
    }
  }
  integrated() {
    const s = this.subs, blocks = [];
    for (let i = 0; i + 3 < s.length; i++) {
      const z = (s[i] + s[i + 1] + s[i + 2] + s[i + 3]) / 4;
      if (!isNaN(z)) blocks.push(z);
    }
    const L = z => -0.691 + 10 * Math.log10(z);
    const g1 = blocks.filter(z => z > 0 && L(z) > -70);
    if (!g1.length) return -Infinity;
    const m1 = g1.reduce((a, b) => a + b, 0) / g1.length;
    const rel = L(m1) - 10;
    const g2 = g1.filter(z => L(z) > rel);
    if (!g2.length) return -Infinity;
    return L(g2.reduce((a, b) => a + b, 0) / g2.length);
  }
}

// ---------- Cadena de mejora de voz ----------
// 1) paso-alto 80 Hz  2) expansor descendente suave (1:2, máx. -12 dB) bajo el piso de ruido
// 3) pre-ganancia  4) compresor 3:1 rodilla suave  5) ganancia de normalización + limitador -1 dBFS (anticipación 2 ms)
const dbToLin = d => Math.pow(10, d / 20);
const linToDb = x => 20 * Math.log10(Math.max(x, 1e-12));
const coef = (fs, sec) => Math.exp(-1 / (fs * sec));

export class EnhanceChain {
  constructor(fs, nch, p) {
    this.fs = fs; this.nch = nch;
    this.hp = []; for (let c = 0; c < nch; c++) this.hp.push(Biquad.highpass(fs, 80, 0.7071));
    this.expThr = p.expThr; this.preGain = dbToLin(p.preGainDb || 0);
    this.finalGain = dbToLin(p.finalGainDb || 0);
    this.useFinal = !!p.useFinal;
    this.cThr = -20; this.cRatio = 3; this.cKnee = 6;
    this.eAtt = coef(fs, 0.003); this.eRel = coef(fs, 0.06);
    this.gOpen = coef(fs, 0.002); this.gClose = coef(fs, 0.08);
    this.cAtt = coef(fs, 0.008); this.cRel = coef(fs, 0.15);
    this.lRel = coef(fs, 0.08);
    this.la = Math.max(1, Math.round(fs * 0.002));
    this.lAtt = Math.exp(-5 / this.la);
    this.ceil = dbToLin(-1);
    this.reset();
  }
  reset() {
    for (const b of this.hp) b.reset();
    this.env = 0; this.eg = 1; this.cenv = 0; this.cg = 1;
    this.lenv = 0; this.lg = 1;
    this.dl = []; for (let c = 0; c < this.nch; c++) this.dl.push(new Float32Array(this.la));
    this.dp = 0;
  }
  process(chs, n) {
    const nch = this.nch;
    for (let i = 0; i < n; i++) {
      // 1) paso-alto
      let pk = 0;
      for (let c = 0; c < nch; c++) {
        const f = this.hp[c], x = chs[c][i];
        const y = f.b0 * x + f.z1; f.z1 = f.b1 * x - f.a1 * y + f.z2; f.z2 = f.b2 * x - f.a2 * y;
        chs[c][i] = y;
        const a = y * y; if (a > pk) pk = a;
      }
      // 2) expansor (detector RMS)
      this.env = pk > this.env ? this.eAtt * this.env + (1 - this.eAtt) * pk : this.eRel * this.env + (1 - this.eRel) * pk;
      const lvl = 10 * Math.log10(this.env + 1e-20);
      let tg = 1;
      if (lvl < this.expThr) tg = dbToLin(Math.max(-12, (lvl - this.expThr)));
      this.eg = tg > this.eg ? this.gOpen * this.eg + (1 - this.gOpen) * tg : this.gClose * this.eg + (1 - this.gClose) * tg;
      // 3) pre-ganancia, 4) compresor (detector de pico)
      const g1 = this.eg * this.preGain;
      const ap = Math.sqrt(pk) * g1;
      this.cenv = ap > this.cenv ? this.cAtt * this.cenv + (1 - this.cAtt) * ap : this.cRel * this.cenv + (1 - this.cRel) * ap;
      const ld = linToDb(this.cenv);
      const over = ld - this.cThr;
      let red = 0;
      if (over > this.cKnee / 2) red = over * (1 - 1 / this.cRatio);
      else if (over > -this.cKnee / 2) { const t = over + this.cKnee / 2; red = (1 - 1 / this.cRatio) * t * t / (2 * this.cKnee); }
      const g = g1 * dbToLin(-red);
      if (!this.useFinal) {
        for (let c = 0; c < nch; c++) chs[c][i] *= g;
        continue;
      }
      // 5) normalización + limitador con anticipación
      const gf = g * this.finalGain;
      let npk = 0;
      for (let c = 0; c < nch; c++) { const v = chs[c][i] * gf; const a = v < 0 ? -v : v; if (a > npk) npk = a; }
      this.lenv = npk > this.lenv ? npk : this.lRel * this.lenv + (1 - this.lRel) * npk;
      const lt = this.lenv > this.ceil ? this.ceil / this.lenv : 1;
      this.lg = lt < this.lg ? this.lAtt * this.lg + (1 - this.lAtt) * lt : this.lRel * this.lg + (1 - this.lRel) * lt;
      const p = this.dp;
      for (let c = 0; c < nch; c++) {
        const d = this.dl[c];
        const outv = d[p] * this.lg;
        d[p] = chs[c][i] * gf;
        chs[c][i] = outv > this.ceil ? this.ceil : (outv < -this.ceil ? -this.ceil : outv);
      }
      this.dp = (p + 1) % this.la;
    }
  }
}

export { dbToLin, linToDb };
