// Lista de edición (EDL) no destructiva: segmentos [inicio, fin) en muestras de la fuente.
export function total(segs) {
  let t = 0;
  for (const g of segs) t += g[1] - g[0];
  return t;
}

export function cumulative(segs) {
  const c = new Float64Array(segs.length + 1);
  for (let i = 0; i < segs.length; i++) c[i + 1] = c[i] + (segs[i][1] - segs[i][0]);
  return c;
}

// índice del segmento que contiene la posición de salida p
export function locate(cum, p) {
  let lo = 0, hi = cum.length - 2;
  if (hi < 0) return -1;
  while (lo < hi) {
    const m = (lo + hi + 1) >> 1;
    if (cum[m] <= p) lo = m; else hi = m - 1;
  }
  return lo;
}

export function deleteRange(segs, a, b) {
  if (b <= a) return segs.map(g => g.slice());
  const out = [];
  let o = 0;
  for (const [s, e] of segs) {
    const L = e - s;
    if (o + L <= a || o >= b) out.push([s, e]);
    else {
      if (a > o) out.push([s, s + (a - o)]);
      if (b < o + L) out.push([s + (b - o), e]);
    }
    o += L;
  }
  return out.filter(g => g[1] > g[0]);
}

export function trim(segs, a, b) {
  const t = total(segs);
  return deleteRange(deleteRange(segs, b, t), 0, a);
}

export function split(segs, p) {
  const out = [];
  let o = 0;
  for (const [s, e] of segs) {
    const L = e - s;
    if (p > o && p < o + L) { out.push([s, s + (p - o)], [s + (p - o), e]); }
    else out.push([s, e]);
    o += L;
  }
  return out;
}

// Elimina varios tramos de salida [a,b) a la vez (se aplican de atrás hacia delante).
export function deleteMany(segs, ranges) {
  const r = ranges.slice().sort((x, y) => y[0] - x[0]);
  let cur = segs;
  for (const [a, b] of r) cur = deleteRange(cur, a, b);
  return cur;
}

// Renderiza n muestras de salida desde outStart en out[c] con microfundido de potencia constante
// (H muestras a cada lado) en cada unión no contigua. Fuera de rango -> silencio.
export function renderInto(src, srcLen, segs, cum, outStart, n, out, H) {
  const nch = out.length;
  const T = cum[cum.length - 1];
  for (let c = 0; c < nch; c++) out[c].fill(0, 0, n);
  if (!segs.length) return;
  let k = locate(cum, Math.max(0, outStart));
  let p = outStart;
  const end = outStart + n;
  while (p < end && p < T && k < segs.length) {
    if (p < 0) { p = 0; continue; }
    const segEnd = cum[k + 1];
    const upto = Math.min(end, segEnd);
    const srcPos = segs[k][0] + (p - cum[k]);
    const cnt = upto - p;
    const o = p - outStart;
    for (let c = 0; c < nch; c++) {
      const sch = src[Math.min(c, src.length - 1)];
      out[c].set(sch.subarray(srcPos, srcPos + cnt), o);
    }
    p = upto;
    if (p >= segEnd) k++;
  }
  // microfundidos en las uniones
  if (H <= 0) return;
  let j = locate(cum, Math.max(0, outStart - H));
  for (; j < segs.length - 1; j++) {
    const J = cum[j + 1];
    if (J - H >= end) break;
    if (segs[j][1] === segs[j + 1][0]) continue; // unión contigua (división): nada que fundir
    const i0 = Math.max(outStart, J - H), i1 = Math.min(end, J + H);
    const eA = segs[j][1], sB = segs[j + 1][0];
    for (let i = i0; i < i1; i++) {
      const d = i - J;
      const t = (d + H) / (2 * H);
      const ga = Math.cos(t * Math.PI / 2), gb = Math.sin(t * Math.PI / 2);
      const ia = eA + d, ib = sB + d;
      for (let c = 0; c < nch; c++) {
        const sch = src[Math.min(c, src.length - 1)];
        const A = ia >= 0 && ia < srcLen ? sch[ia] : 0;
        const B = ib >= 0 && ib < srcLen ? sch[ib] : 0;
        out[c][i - outStart] = A * ga + B * gb;
      }
    }
  }
}
